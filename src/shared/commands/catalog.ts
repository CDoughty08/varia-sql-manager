import type { Platform } from './keybindings'
import type { MenuId } from './menus'
import type { SettingKey } from '../settings/catalog'
import { gitDiffTitle } from '../page-title.ts'
import { actionCommandEntries, newDatabaseCommandEntries, propertiesCommandEntries, restoreCommandEntries, serverActionCommandEntries, tablePropertiesCommandEntries } from '../actions/catalog.ts'
import { designerCommandEntries } from '../designer/catalog.ts'
import { queryOutputWhen } from './scopes.ts'
import { scriptCommandEntries, scriptUnavailableHint } from '../scripting/catalog.ts'
import { operationsCommandEntries } from '../ssis/operations.ts'
import { executionCommandEntries } from '../ssis/execution.ts'
import { jobActivityCommandEntries } from '../agent/jobs.ts'
import { fleetJobActivityCommandEntries } from '../agent/fleet.ts'
import { jobCategoryCommandEntries } from '../agent/categories.ts'
import { agentJobCommandEntries } from '../actions/agent-job.ts'
import { agentAlertCommandEntries } from '../actions/agent-alert.ts'
import { agentOperatorCommandEntries } from '../actions/agent-operator.ts'
import { agentScheduleCommandEntries } from '../actions/agent-schedule.ts'
import { createFromCommandEntries } from '../agent/create-from.ts'
import { jobPromoteCommandEntries } from '../agent/job-promote.ts'
import { agentProxyCommandEntries } from '../actions/agent-proxy.ts'
import { logViewerCommandEntries } from '../agent/history.ts'
import { errorLogCommandEntries } from '../agent/error-log.ts'
import { agentOverviewCommandEntries } from '../agent/overview.ts'
import { jobHistoryCommandEntries } from '../bigquery/history-catalog.ts'
import type { IconId } from '../icons.ts'
import { ssisCommandEntries } from '../ssis/catalog.ts'
import { catalogPropertiesCommandEntries } from '../ssis/catalog-properties.ts'
import { bothProviders, providerAllows, providersOf, type ProviderContext, type ProviderId } from '../providers.ts'
import { workspaceIds, type WorkspaceId } from '../workspace.ts'
import type { BackendMethod } from '../contracts'

export type Category = 'File' | 'Edit' | 'View' | 'Query' | 'Connection' | 'Object Explorer' | 'Table Designer' | 'Database Properties' | 'Table Properties' | 'New Database' | 'Restore Database' | 'Integration Services' | 'Tools' | 'Activity Monitor' | 'Preferences' | 'Developer' | 'Help' | 'SQL Server Agent' | 'BigQuery'
/** Electron roles a command can stand for: native menus show `{ role }`, while custom menus and the palette run its handler. */
export type RoleName = 'cut' | 'copy' | 'paste' | 'delete' | 'selectAll' | 'reload' | 'toggleDevTools' | 'resetZoom' | 'zoomIn' | 'zoomOut' | 'togglefullscreen' | 'quit'
/** The roles the renderer may ask main to run (`varia:run-role`); quitting goes through the renderer's own close flow instead. */
export const rendererRoles = ['cut', 'copy', 'paste', 'delete', 'selectAll', 'reload', 'toggleDevTools', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen'] as const satisfies readonly RoleName[]
export type RendererRole = typeof rendererRoles[number]

/**
 * One keybinding. `key` applies to every platform unless `win`, `linux`, or `mac` overrides it (`null` leaves that
 * platform unbound). Specs follow `parseKeySpec`: `mod+shift+p`, or a two-part chord such as `mod+k mod+c`.
 */
export interface KeybindingSpec {
  readonly key?: string
  readonly win?: string | null
  readonly linux?: string | null
  readonly mac?: string | null
  /** Any context key, focus keys included. */
  readonly when?: string
  /** Monaco or Chromium dispatches the key; the catalogue uses it only for labels, menus, and conflict checks. */
  readonly native?: true
  /**
   * Varia registers this two-part chord with Monaco (`registerEditorBridge`), which dispatches it in editor text, chord
   * mode included. It requires `native`, a `mod+k` first part, and no `when`.
   */
  readonly bridge?: true
  /** Auto-repeat runs the command again; otherwise a repeated key is consumed without running it. */
  readonly allowRepeat?: true
  /** The key also works while a modal dialog is open. Only `allowInModal` commands may have such a key. */
  readonly modal?: true
}
export interface MenuPlacement {
  readonly menu: MenuId
  /** `<digit or z>_<name>`: groups sort by name and are separated in the menu. */
  readonly group: string
  readonly order: number
  /** The menu label when it differs from the palette title. */
  readonly title?: string
  readonly platforms?: readonly Platform[]
  /**
   * The access key in Windows and Linux menus: a letter or digit of the shown title, underlined at its first occurrence
   * that starts a word, else at its first occurrence. Without one, `assignMnemonics` picks a free letter.
   */
  readonly mnemonic?: string
  /**
   * Context menus only, over static, state, and target keys; menubar placements never have one, so native menus need
   * no focus state.
   */
  readonly when?: string
}
export interface CommandDescriptor {
  readonly title: string
  readonly category?: Category
  readonly icon?: IconId
  readonly keywords?: readonly string[]
  /** Static and state context keys only. */
  readonly precondition?: string
  /** Static and state context keys only; a command with `toggled` is a checkbox in menus. */
  readonly toggled?: string
  /** Shown when someone picks the command while it is unavailable. */
  readonly unavailableHint?: string
  readonly keybindings?: readonly KeybindingSpec[]
  readonly menus?: readonly MenuPlacement[]
  readonly palette?: false
  /** The command still runs while a modal dialog is open. */
  readonly allowInModal?: true
  /** The Electron role native menus show for this command; it then has only native keybindings. */
  readonly role?: RoleName
  /** The title on one platform when no placement title applies, such as macOS's "Reveal in Finder". */
  readonly platformTitles?: Partial<Record<Platform, string>>
  /** The title follows an integer setting: `{n}` in `template` is its value (`commandTitle`); `title` is the default's. */
  readonly titleSetting?: { readonly setting: SettingKey; readonly template: string }
  /**
   * The engines it works for; absent, SQL Server only (`defaultProviders`), so an entry that forgets it is unavailable for
   * BigQuery rather than half-working. `commandProviderKey` names the context key it is checked against.
   */
  readonly providers?: readonly ProviderId[]
  /** The backend methods it runs, for the providers lint: an entry that declares `bigquery` runs only methods that serve it. */
  readonly methods?: readonly BackendMethod[]
  /**
   * `own`: its handler acts on an object it finds itself (a Peek card, a Search Objects tab or hit) or on none of an engine's
   * (the Connect dialog, the Entra token cache), not the active document or the Explorer selection, so no context key names
   * its engine; only a menu opened on an object checks it, and the method gate refuses another engine's request.
   */
  readonly providerContext?: 'own'
  /**
   * The workspaces whose keybindings may invoke this command; absent, SQL Workbench only (`['sql']`), so SQL-only keys
   * never fire against a hidden SQL Workbench while SSIS Studio is active. Global shell commands declare `bothWorkspaces`.
   */
  readonly workspaces?: readonly WorkspaceId[]
}

/** Provider-neutral entries (editing, results, layout, help): they work the same for every engine. */
const both = bothProviders
/** Workspace-neutral entries (shell, palette, search, workspace switch, preferences, zoom, help): active in SQL and SSIS. */
const bothWorkspaces: readonly WorkspaceId[] = workspaceIds
const sqlOnlyWorkspace: readonly WorkspaceId[] = ['sql']
const ssisOnlyWorkspace: readonly WorkspaceId[] = ['ssis']
const ssisCanvasKeys = 'ssisCanvasFocus && !textInputFocus'
const ssisCanvasSurfaceKeys = 'ssisCanvasSurfaceFocus && !textInputFocus'
const ssisCanvasReady = 'ssisStudioEnabled && ssisSolutionOpen && ssisPackageShown'
const openPackageFirst = 'Open a package first.'
const openFirst = 'Open a query first.'
const tabKeys = 'documentTabFocus && !inputFocus'
const noServer = 'No server is connected.'
const secondQuery = 'Open a second query first.'
const noFile = 'Save this query to a file first.'
const noBookmarks = 'No bookmarks are set.'
const noDocumentBookmarks = 'This query has no bookmarks.'
const definitionHint = 'Put the caret on an object name in a connected query.'
const openMonitor = 'Open the Activity Monitor first (Tools: Activity Monitor).'

/**
 * Every command, with its keys, menu placements, and enablement. Main builds native menus from its own compiled copy,
 * so neither structure nor strings cross IPC; the renderer registers a handler for each id.
 */
export const commandCatalog = {
  'file.new': {
    title: 'New Query', category: 'File', icon: 'new-file', precondition: '!documentBusy', providers: both,
    keybindings: [{ key: 'mod+n' }], menus: [{ menu: 'file', group: '1_file', order: 1, mnemonic: 'n' }]
  },
  // SSMS's default query shortcuts (Alt+F1 sp_help, Ctrl+1 sp_who, Ctrl+2 sp_lock) as palette commands, without keys:
  // Ctrl+1 to Ctrl+9 pick query tabs and results, and Alt+F1 is a desktop key on some Linux desktops (os-keys.ts). Each opens
  // a New Query with the call, which the user runs. sp_lock is deprecated and, as with SSMS's Ctrl+2, absent from Azure SQL
  // Database (sys.dm_tran_locks replaces it).
  'query.newSpHelp': {
    title: 'New Query with sp_help', category: 'File', icon: 'new-file', precondition: '!documentBusy',
    keywords: ['ssms', 'shortcut', 'procedure', 'object', 'describe', 'help']
  },
  'query.newSpWho': {
    title: 'New Query with sp_who', category: 'File', icon: 'new-file', precondition: '!documentBusy',
    keywords: ['ssms', 'shortcut', 'procedure', 'sessions', 'processes', 'who']
  },
  'query.newSpLock': {
    title: 'New Query with sp_lock', category: 'File', icon: 'new-file', precondition: '!documentBusy',
    keywords: ['ssms', 'shortcut', 'procedure', 'locks', 'blocking', 'transactions']
  },
  'file.open': {
    title: 'Open File…', category: 'File', icon: 'folder-opened', precondition: '!documentBusy', providers: both,
    keybindings: [{ key: 'mod+o' }], menus: [{ menu: 'file', group: '1_file', order: 2, title: 'Open…', mnemonic: 'o' }]
  },
  'file.save': {
    title: 'Save', category: 'File', icon: 'save', precondition: 'hasActiveDocument && !documentBusy', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    // In a results grid, Ctrl+S saves its results (SSMS); on an SSIS canvas, ssisCanvas.save owns Ctrl+S.
    keybindings: [{ key: 'mod+s', when: '!outputGridFocus && !ssisCanvasFocus' }], menus: [{ menu: 'file', group: '1_file', order: 3, mnemonic: 's' }, { menu: 'documentTab.context', group: '1_save', order: 1, mnemonic: 's' }]
  },
  // SSMS's Save As has no key on Windows: Ctrl+Shift+S is Save All there. macOS keeps ⇧⌘S, its Save As key.
  'file.saveAs': {
    title: 'Save As…', category: 'File', icon: 'save-as', precondition: 'activeDocumentIsText && !documentBusy', unavailableHint: openFirst, providers: both,
    keybindings: [{ mac: 'mod+shift+s' }],
    menus: [{ menu: 'file', group: '1_file', order: 4, mnemonic: 'a' }, { menu: 'documentTab.context', group: '1_save', order: 2, mnemonic: 'a' }]
  },
  // The queries with unsaved changes, in tab order; a query never saved asks for its file. ⌥⌘S on macOS, where ⇧⌘S is Save As.
  'file.saveAll': {
    title: 'Save All', category: 'File', icon: 'save-all', precondition: 'anyDocumentDirty && !documentBusy', unavailableHint: 'No query has unsaved changes.', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ win: 'ctrl+shift+s', linux: 'ctrl+shift+s', mac: 'alt+mod+s' }], menus: [{ menu: 'file', group: '1_file', order: 5, mnemonic: 'l' }]
  },
  // File › Recent Files' items run this with their entry (`recentFile`); without one, it picks from the list.
  'file.openRecent': {
    title: 'Open Recent File…', category: 'File', icon: 'history', keywords: ['recent', 'mru'], precondition: 'hasRecentFiles && !documentBusy', providers: both,
    unavailableHint: 'No files were opened recently.'
  },
  'file.clearRecent': { title: 'Clear Recent Files', category: 'File', keywords: ['recent', 'mru'], precondition: 'hasRecentFiles', unavailableHint: 'No files were opened recently.', providers: both },
  // The Recover dialog again, for documents AutoRecover kept that were neither recovered nor discarded when it first showed.
  'file.recoverUnsaved': {
    title: 'Recover Unsaved Documents…', category: 'File', icon: 'history', keywords: ['autorecover', 'recover', 'recovery', 'crash', 'unsaved', 'queries'], precondition: 'hasRecoveryFiles', providers: both,
    unavailableHint: 'AutoRecover has nothing to recover.'
  },
  // Main runs it as Windows ends the session (shut down, restart, log off): a copy of every unsaved query before the process can be ended.
  'file.autoRecoverNow': {
    title: 'Save AutoRecover Copies Now', category: 'File', palette: false, allowInModal: true, providers: both, workspaces: bothWorkspaces
  },
  'file.close': {
    title: 'Close Query', category: 'File', icon: 'close', precondition: 'hasActiveDocument && !documentBusy', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    // Delete and Backspace on a focused tab, as Dockview's tabs close; a key pressed on a tab closes that tab.
    keybindings: [{ key: 'mod+w' }, { win: 'ctrl+f4', linux: 'ctrl+f4' }, { key: 'delete', when: tabKeys }, { key: 'backspace', when: tabKeys }],
    menus: [{ menu: 'file', group: '2_close', order: 1, mnemonic: 'c' }, { menu: 'documentTab.context', group: '2_close', order: 1, title: 'Close', mnemonic: 'c' }]
  },
  // The document tab menu's commands act on the tab it was opened for (`tabId`), otherwise on the active document.
  'file.closeOthers': {
    title: 'Close All But This', category: 'File', precondition: 'multipleDocuments && !documentBusy', unavailableHint: 'First open another tab in the same group that is not pinned.', providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'documentTab.context', group: '2_close', order: 2, mnemonic: 'b' }]
  },
  'file.closeToRight': {
    title: 'Close to the Right', category: 'File', precondition: 'multipleDocuments && !documentBusy', unavailableHint: secondQuery, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'documentTab.context', group: '2_close', order: 3, mnemonic: 'g' }]
  },
  'file.closeAll': {
    title: 'Close All', category: 'File', icon: 'close-all', keywords: ['documents'], precondition: 'hasActiveDocument && !documentBusy', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'window', group: '2_documents', order: 3, title: 'Close All Documents', mnemonic: 'l' }, { menu: 'documentTab.context', group: '2_close', order: 4, mnemonic: 'l' }]
  },
  'file.reopenClosed': {
    title: 'Reopen Closed Query', category: 'File', icon: 'history', keywords: ['restore', 'closed', 'undo'], precondition: '!documentBusy', providers: both,
    unavailableHint: 'There are no closed queries to reopen.', keybindings: [{ key: 'mod+shift+t' }],
    menus: [{ menu: 'documentTab.context', group: '2_close', order: 5, mnemonic: 'q' }, { menu: 'file', group: '2_close', order: 2, mnemonic: 'p' }]
  },
  // Disabled, with the hint, for a query that has never been saved.
  'file.copyPath': {
    title: 'Copy Full Path', category: 'File', precondition: 'hasActiveDocument', unavailableHint: noFile, providers: both,
    menus: [{ menu: 'documentTab.context', group: '3_file', order: 1, mnemonic: 'p' }]
  },
  'file.revealInFolder': {
    title: 'Open Containing Folder', category: 'File', icon: 'folder-opened', precondition: 'hasActiveDocument', unavailableHint: noFile, platformTitles: { darwin: 'Reveal in Finder' }, providers: both,
    menus: [{ menu: 'documentTab.context', group: '3_file', order: 2, mnemonic: 'o' }]
  },
  // Custom menus run the renderer's close flow; native menus show Electron's quit role. Exit and Quit pick their own mnemonic.
  'window.close': {
    title: 'Close Window', palette: false, allowInModal: true, role: 'quit', platformTitles: { win32: 'Exit', linux: 'Quit' }, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ win: 'alt+f4', native: true }, { linux: 'ctrl+q', native: true }], menus: [{ menu: 'file', group: 'z_quit', order: 1, platforms: ['win32', 'linux'] }]
  },
  'edit.undo': {
    title: 'Undo', category: 'Edit', icon: 'discard', allowInModal: true, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+z', native: true }], menus: [{ menu: 'edit', group: '1_undo', order: 1, mnemonic: 'u' }, { menu: 'input.context', group: '1_undo', order: 1, mnemonic: 'u' }]
  },
  'edit.redo': {
    title: 'Redo', category: 'Edit', icon: 'redo', allowInModal: true, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ win: 'ctrl+y', linux: 'ctrl+y', mac: 'mod+shift+z', native: true }, { win: 'ctrl+shift+z', linux: 'ctrl+shift+z', native: true }],
    menus: [{ menu: 'edit', group: '1_undo', order: 2, mnemonic: 'r' }, { menu: 'input.context', group: '1_undo', order: 2, mnemonic: 'r' }]
  },
  // Electron's roles: Chromium edits text fields and the editor's EditContext itself, so these keys are only labels here.
  'edit.cut': {
    title: 'Cut', category: 'Edit', icon: 'cut', palette: false, allowInModal: true, role: 'cut', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+x', native: true }],
    menus: [{ menu: 'edit', group: '2_clipboard', order: 1, mnemonic: 't' }, { menu: 'editor.context', group: '3_clipboard', order: 1, mnemonic: 't' }, { menu: 'input.context', group: '2_clipboard', order: 1, mnemonic: 't' }]
  },
  'edit.copy': {
    title: 'Copy', category: 'Edit', icon: 'copy', palette: false, allowInModal: true, role: 'copy', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+c', native: true }],
    menus: [{ menu: 'edit', group: '2_clipboard', order: 2, mnemonic: 'c' }, { menu: 'editor.context', group: '3_clipboard', order: 2, mnemonic: 'c' }, { menu: 'input.context', group: '2_clipboard', order: 2, mnemonic: 'c' }]
  },
  'edit.paste': {
    title: 'Paste', category: 'Edit', icon: 'clippy', palette: false, allowInModal: true, role: 'paste', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+v', native: true }],
    menus: [{ menu: 'edit', group: '2_clipboard', order: 3, mnemonic: 'p' }, { menu: 'editor.context', group: '3_clipboard', order: 3, mnemonic: 'p' }, { menu: 'input.context', group: '2_clipboard', order: 3, mnemonic: 'p' }]
  },
  'edit.delete': {
    title: 'Delete', category: 'Edit', palette: false, allowInModal: true, role: 'delete', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'delete', native: true }], menus: [{ menu: 'edit', group: '2_clipboard', order: 4, mnemonic: 'd' }, { menu: 'input.context', group: '2_clipboard', order: 4, mnemonic: 'd' }]
  },
  'edit.selectAll': {
    title: 'Select All', category: 'Edit', palette: false, allowInModal: true, role: 'selectAll', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+a', native: true }], menus: [{ menu: 'edit', group: '2_clipboard', order: 5, mnemonic: 'a' }, { menu: 'input.context', group: '3_select', order: 1, mnemonic: 'a' }]
  },
  'window.explorer': {
    title: 'Show Object Explorer', category: 'View', icon: 'list-tree', keywords: ['servers', 'tree'], keybindings: [{ key: 'f8' }], providers: both,
    menus: [{ menu: 'window', group: '1_panes', order: 1, title: 'Object Explorer', mnemonic: 'o' }]
  },
  'window.editor': {
    title: 'Show Query Editor', category: 'View', icon: 'window', providers: both,
    menus: [{ menu: 'window', group: '1_panes', order: 2, title: 'Query Editor', mnemonic: 'e' }]
  },
  'window.results': {
    title: 'Show Results', category: 'View', icon: 'table', keywords: ['output', 'grid'], precondition: 'activeDocumentIsQuery', unavailableHint: openFirst, providers: both,
    menus: [{ menu: 'window', group: '1_panes', order: 3, title: 'Results', mnemonic: 'u' }]
  },
  'window.messages': {
    title: 'Show Messages', category: 'View', icon: 'output', keywords: ['output', 'errors', 'print'], precondition: 'activeDocumentIsQuery', unavailableHint: openFirst, providers: both,
    menus: [{ menu: 'window', group: '1_panes', order: 4, title: 'Messages', mnemonic: 'm' }]
  },
  'window.plan': {
    title: 'Show Execution Plan', category: 'View', icon: 'execution-plan', keywords: ['output', 'showplan', 'plan'], providers: both,
    precondition: 'activeDocumentIsQuery && hasExecutionPlan', unavailableHint: openFirst,
    menus: [{ menu: 'window', group: '1_panes', order: 5, title: 'Execution Plan', mnemonic: 'x' }]
  },
  'window.planHistory': {
    title: 'Plan History', category: 'View', icon: 'plan-history', keywords: ['execution', 'showplan', 'retained', 'snapshots', 'compare'], providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'window', group: '1_panes', order: 6, mnemonic: 'y' }]
  },
  'window.statistics': {
    title: 'Show Client Statistics', category: 'View', icon: 'graph', keywords: ['output', 'bytes', 'timing'], providers: both,
    precondition: 'activeDocumentIsQuery && hasClientStatistics', unavailableHint: openFirst,
    menus: [{ menu: 'window', group: '1_panes', order: 10, title: 'Client Statistics', mnemonic: 'c' }]
  },
  'view.toggleResultsPane': {
    title: 'Toggle Results Pane', category: 'View', icon: 'output', keywords: ['results', 'messages', 'output', 'hide', 'show'], precondition: 'activeDocumentIsQuery', unavailableHint: openFirst, toggled: 'outputPaneVisible', providers: both,
    keybindings: [{ key: 'mod+r' }], menus: [{ menu: 'window', group: '1_panes', order: 7, title: 'Show Results Pane', mnemonic: 'h' }]
  },
  'view.toggleOutputPosition': {
    title: 'Toggle Output Position', category: 'View', icon: 'layout', keywords: ['results', 'below', 'right', 'side'], providers: both,
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    menus: [{ menu: 'window', group: '1_panes', order: 8 }]
  },
  'window.switchPane': {
    title: 'Switch Between Query and Results', category: 'View', icon: 'output', keywords: ['results', 'editor', 'focus'], precondition: 'activeDocumentIsQuery', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'f6', when: '!activityMonitorFocus' }, { key: 'shift+f6', when: '!activityMonitorFocus' }]
  },
  'layout.save': {
    title: 'Save Window Layout…', category: 'View', providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'view', group: '1_layout', order: 1, mnemonic: 's' }, { menu: 'window', group: '3_layout', order: 1, mnemonic: 's' }]
  },
  'layout.load': {
    title: 'Load Window Layout…', category: 'View', providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'view', group: '1_layout', order: 2, mnemonic: 'l' }, { menu: 'window', group: '3_layout', order: 2, mnemonic: 'a' }]
  },
  'layout.reset': {
    title: 'Reset Window Layout', category: 'View', providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'view', group: '1_layout', order: 3, mnemonic: 'r' }, { menu: 'window', group: '3_layout', order: 3, mnemonic: 'r' }]
  },
  'query.execute': {
    title: 'Execute', category: 'Query', icon: 'play', keywords: ['run', 'go'], methods: ['query.execute'], providers: both,
    // A remembered offline query opens the explicit Connect dialog first; its handler rechecks the exact target lifecycle.
    precondition: 'activeDocumentIsQuery && !queryRunning && !documentBusy && (activeDocumentConnected || backendReady)',
    unavailableHint: 'Open a query, wait for its running query to finish, and reconnect a lost connection.',
    // The query's bar shows F5 on Execute, so its keys work there too, as in SSMS's SQL Editor toolbar.
    // F5 also runs the query from its output, as in SSMS's results pane.
    keybindings: [{ key: 'f5', when: 'editorFocus || queryBarFocus' }, { key: 'mod+enter', when: 'editorFocus || queryBarFocus' }, { win: 'ctrl+e', linux: 'ctrl+e', when: 'editorFocus || queryBarFocus' },
      { key: 'f5', when: queryOutputWhen }],
    menus: [{ menu: 'query', group: '1_execute', order: 1, mnemonic: 'x' }, { menu: 'editor.context', group: '2_execute', order: 1, mnemonic: 'x' }]
  },
  'query.executeStatementAtCaret': {
    title: 'Execute Current Statement', category: 'Query', icon: 'play', keywords: ['statement', 'caret', 'current', 'block', 'run', 'go'],
    methods: ['language.resolveStatement', 'query.execute'], providers: both,
    precondition: 'activeDocumentIsQuery && !queryRunning && !documentBusy && !activeDocumentIsMultiServer && (activeDocumentConnected || backendReady)',
    unavailableHint: 'Open a single-server query, wait for its running query to finish, and reconnect a lost connection.',
    keybindings: [{ key: 'mod+shift+enter', when: 'editorFocus || queryBarFocus' }],
    menus: [{ menu: 'query', group: '1_execute', order: 2, mnemonic: 'u' }, { menu: 'editor.context', group: '2_execute', order: 2, mnemonic: 'u' }]
  },
  'query.cancel': {
    title: 'Cancel Executing Query', category: 'Query', icon: 'debug-stop', precondition: 'queryRunning && !queryCanceling', unavailableHint: 'No query is running in this tab.', providers: both, methods: ['query.cancel'],
    keybindings: [{ win: 'alt+pause', linux: 'alt+pause' }],
    menus: [{ menu: 'query', group: '1_execute', order: 3, mnemonic: 'c' }, { menu: 'editor.context', group: '2_execute', order: 3, mnemonic: 'n' }]
  },
  'query.parse': {
    title: 'Parse', category: 'Query', icon: 'parse', keywords: ['syntax', 'validate', 'parseonly', 'check'], methods: ['query.parse'],
    precondition: 'activeDocumentIsQuery && activeDocumentConnected && !queryRunning && !documentBusy && !activeDocumentIsMultiServer',
    unavailableHint: 'Connect an idle SQL Server query to parse its T-SQL syntax.',
    keybindings: [{ win: 'ctrl+f5', linux: 'ctrl+f5', mac: 'alt+mod+f5', when: 'editorFocus || queryBarFocus' }],
    menus: [{ menu: 'query', group: '1_execute', order: 4, mnemonic: 'p' }, { menu: 'editor.context', group: '2_execute', order: 4, mnemonic: 'r' }]
  },
  'query.includeActualPlan': {
    title: 'Include Actual Execution Plan', category: 'Query', icon: 'execution-plan', keywords: ['statistics', 'xml', 'showplan', 'capture'],
    precondition: 'activeDocumentIsQuery && !queryRunning && !documentBusy && !activeDocumentIsMultiServer', toggled: 'includeActualPlan',
    keybindings: [{ win: 'ctrl+m', linux: 'ctrl+m', when: 'editorFocus || queryBarFocus' }],
    menus: [{ menu: 'query', group: '1_execute', order: 5, mnemonic: 'i' }]
  },
  'query.includeLivePlan': {
    title: 'Include Live Execution Plan', category: 'Query', icon: 'execution-plan', keywords: ['profiling', 'statistics', 'progress'],
    precondition: 'activeDocumentIsQuery && !queryRunning && !documentBusy && !activeDocumentIsMultiServer', toggled: 'includeLivePlan',
    menus: [{ menu: 'query', group: '1_execute', order: 6, mnemonic: 'l' }]
  },
  'query.estimatePlan': {
    title: 'Display Estimated Execution Plan', category: 'Query', icon: 'execution-plan', keywords: ['compile', 'xml', 'showplan'], methods: ['plans.estimate'],
    precondition: 'activeDocumentIsQuery && activeDocumentConnected && !queryRunning && !documentBusy && !activeDocumentIsMultiServer',
    unavailableHint: 'Connect an idle query to a server to estimate its execution plan.',
    keybindings: [{ key: 'mod+l', when: 'editorFocus || queryBarFocus' }],
    menus: [{ menu: 'query', group: '1_execute', order: 7, mnemonic: 'e' }, { menu: 'editor.context', group: '2_execute', order: 5, mnemonic: 'd' }]
  },
  'query.estimateSessionPlan': {
    title: 'Display Estimated Plan in Query Session', category: 'Query', icon: 'execution-plan', keywords: ['compile', 'showplan', 'temporary', 'session'],
    precondition: 'activeDocumentIsQuery && activeDocumentConnected && !queryRunning && !documentBusy && !activeDocumentIsMultiServer',
    unavailableHint: 'Connect an idle query to estimate using its SQL session. Capture resets @@ROWCOUNT and @@ERROR.',
    menus: [{ menu: 'query', group: '1_execute', order: 8 }, { menu: 'editor.context', group: '2_execute', order: 6 }]
  },
  'query.includeClientStatistics': {
    title: 'Include Client Statistics', category: 'Query', icon: 'graph', keywords: ['bytes', 'roundtrips', 'timing'],
    precondition: 'activeDocumentIsQuery && !queryRunning && !documentBusy && !activeDocumentIsMultiServer', toggled: 'includeClientStatistics',
    keybindings: [{ win: 'alt+shift+s', linux: 'alt+shift+s', when: 'editorFocus || queryBarFocus' }],
    menus: [{ menu: 'query', group: '1_execute', order: 9, mnemonic: 's' }]
  },
  // The Session chip's mode switch (docs/bigquery.md, Session defaults): Fresh each run ends the tab's session first.
  'query.toggleBigQuerySessionMode': {
    title: 'Toggle Session Mode', category: 'BigQuery', icon: 'history', keywords: ['bigquery', 'session', 'fresh', 'temp', 'variables', 'console', 'studio'],
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer && !documentBusy', providers: ['bigquery'],
    unavailableHint: 'Open a BigQuery query tab first.'
  },
  // Reset in the query bar: the tab's BigQuery session's @@dataset_project_id and @@dataset_id back to NULL.
  'query.resetBigQuerySessionDefaults': {
    title: 'Reset Session Default Project and Dataset', category: 'BigQuery', icon: 'discard', keywords: ['bigquery', 'session', 'default', 'project', 'dataset', 'reset'],
    precondition: 'activeDocumentIsQuery && activeDocumentConnected && !activeDocumentIsMultiServer && !queryRunning', providers: ['bigquery'], methods: ['bigquery.resetSessionDefaults'],
    unavailableHint: 'Connect this BigQuery query tab and let its query finish first.'
  },
  'bigquery.openParameters': {
    title: 'Open Query Parameters', category: 'BigQuery', icon: 'symbol-parameter', keywords: ['bigquery', 'parameters', 'param', 'named', 'positional', 'bind', 'values'],
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer && !documentBusy', providers: ['bigquery'],
    unavailableHint: 'Open a BigQuery query tab first.'
  },
  'bigquery.resetTodaySpend': {
    title: "Reset Today's Spend", category: 'BigQuery', icon: 'clear-all', keywords: ['bigquery', 'spend', 'cost', 'today', 'reset', 'bytes', 'counter'],
    providers: ['bigquery'], providerContext: 'own'
  },
  'query.resetClientStatistics': {
    title: 'Reset Client Statistics', category: 'Query', icon: 'clear-all', precondition: 'activeDocumentIsQuery && !queryRunning && !documentBusy && !activeDocumentIsMultiServer',
    menus: [{ menu: 'query', group: '1_execute', order: 10, mnemonic: 'r' }]
  },
  'query.commitTransaction': {
    title: 'Commit Open Transaction', category: 'Query', icon: 'git-commit', keywords: ['transaction', 'commit', 'trancount'],
    precondition: 'activeDocumentIsQuery && activeDocumentConnected && !queryRunning && !documentBusy && !activeDocumentIsMultiServer && activeTabHasOpenTransaction && !activeTabReadOnlyLocked',
    providers: both, methods: ['query.transactionAction'],
    unavailableHint: 'Connect an idle, unlocked query tab with an open transaction to commit it.'
  },
  'query.rollbackTransaction': {
    title: 'Roll Back Open Transaction', category: 'Query', icon: 'discard', keywords: ['transaction', 'rollback', 'trancount', 'abort'],
    precondition: 'activeDocumentIsQuery && activeDocumentConnected && !queryRunning && !documentBusy && !activeDocumentIsMultiServer && activeTabHasOpenTransaction',
    providers: both, methods: ['query.transactionAction'],
    unavailableHint: 'Connect an idle query tab with an open transaction to roll it back.'
  },
  // A BigQuery tab's own "Don't ask again" for the cost-threshold prompt (docs/bigquery.md, Cost): ticked while it asks.
  'query.askBeforeCostlyQueries': {
    title: 'Ask Before Costly Queries in This Tab', category: 'Query', icon: 'bell', keywords: ['bigquery', 'cost', 'prompt', 'threshold', 'estimate', 'ignore', 'skip', 'warning', 'bytes'],
    precondition: "activeTabCostPrompt == 'asks' || activeTabCostPrompt == 'skipped'", toggled: "activeTabCostPrompt == 'asks'",
    // Every engine: a Cross-Engine tab's file view and T-SQL pane count as SQL Server, and the precondition already
    // limits it to a tab with a BigQuery connection.
    providers: both,
    unavailableHint: 'Connect this tab to BigQuery. If the cost prompt is off in Tools › Options or for the connection (its Advanced Properties), turn it on there first.',
    menus: [{ menu: 'query', group: '2_cost', order: 1 }]
  },
  'workbench.showCommands': {
    title: 'Show All Commands', palette: false, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+shift+p' }, { key: 'f1' }],
    menus: [{ menu: 'view', group: '0_palette', order: 1, title: 'Command Palette…', mnemonic: 'c' }, { menu: 'editor.context', group: '9_palette', order: 1, title: 'Command Palette…', mnemonic: 'a' }]
  },
  // Shift+F10 and the context-menu key open the focused element's context menu, in dialogs too (text fields).
  'workbench.showContextMenu': {
    title: 'Show Context Menu', palette: false, allowInModal: true, precondition: '!quickInputVisible', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'shift+f10', modal: true }, { win: 'contextmenu', linux: 'contextmenu', modal: true }]
  },
  'workspace.switchSql': {
    title: 'Switch to SQL Workbench', category: 'View', icon: 'database', keywords: ['workspace', 'sql', 'workbench', 'switch'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.', toggled: "activeWorkspace == 'sql'",
    providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'view', group: '0_workspace', order: 1, title: 'SQL Workbench', mnemonic: 'w' }]
  },
  'workspace.switchSsis': {
    title: 'Switch to SSIS Studio', category: 'View', icon: 'ssis-package', keywords: ['workspace', 'ssis', 'studio', 'switch', 'etl', 'dtsx'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.', toggled: "activeWorkspace == 'ssis'",
    providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'view', group: '0_workspace', order: 2, title: 'SSIS Studio', mnemonic: 'u' }]
  },
  'workspace.toggle': {
    title: 'Toggle SQL Workbench / SSIS Studio', category: 'View', icon: 'ssis-workspace-switch', keywords: ['workspace', 'toggle', 'switch', 'sql', 'ssis', 'studio'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.',
    providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+shift+w', when: 'ssisStudioEnabled' }]
  },
  'workbench.quickOpen': {
    title: 'Go to Query…', icon: 'go-to-file', precondition: 'hasActiveDocument', unavailableHint: 'No queries are open.', providers: both,
    keybindings: [{ key: 'mod+p' }], menus: [{ menu: 'view', group: '0_palette', order: 2, mnemonic: 'g' }]
  },
  'connection.connect': {
    providerContext: 'own',
    title: 'Connect to Server…', category: 'Connection', icon: 'plug', keywords: ['login', 'server'], precondition: 'backendReady',
    unavailableHint: 'The backend is still starting.', workspaces: bothWorkspaces,
    menus: [
      { menu: 'file', group: '0_connect', order: 1, mnemonic: 'e' }, { menu: 'query.connection', group: '1_connect', order: 1, title: 'Connect…', mnemonic: 'c' },
      { menu: 'explorer.context', group: '0_connect', order: 1, title: 'Connect…', mnemonic: 'c', when: "(explorerNode == 'server' && !explorerMultiSelected) || explorerNode == 'background'" },
      { menu: 'explorer.tools', group: '0_connect', order: 1, title: 'Connect…', mnemonic: 'o' }
    ]
  },
  'connection.disconnect': {
    title: 'Disconnect from Server…', category: 'Connection', icon: 'debug-disconnect', precondition: 'hasConnection && !documentBusy', unavailableHint: noServer, providers: both,
    // A server node's menu (and Object Explorer's ⋯ menu, for the selected node's server) disconnects that server without asking which.
    menus: [
      { menu: 'file', group: '0_connect', order: 2, mnemonic: 'd' },
      { menu: 'explorer.context', group: '0_connect', order: 2, title: 'Disconnect', mnemonic: 'd', when: "explorerNode == 'server' && !explorerServerLost && !explorerMultiSelected" },
      { menu: 'explorer.tools', group: '0_connect', order: 2, title: 'Disconnect', mnemonic: 'd', when: '!explorerToolsLost' }
    ]
  },
  'connection.disconnectAndRemove': {
    title: 'Disconnect and Remove from Explorer', category: 'Connection', icon: 'close', keywords: ['disconnect', 'remove', 'explorer'],
    precondition: 'hasConnection && !documentBusy', unavailableHint: noServer, providers: both,
    menus: [
      { menu: 'explorer.context', group: '0_connect', order: 3, mnemonic: 'o', when: "explorerNode == 'server' && !explorerServerLost && !explorerMultiSelected" },
      { menu: 'explorer.tools', group: '0_connect', order: 3, mnemonic: 'v', when: '!explorerToolsLost' }
    ]
  },
  // Not in SSMS: labels a connected server Production, Staging, Test, Development or a custom label, saved with its entry.
  // A server node's menu labels that server; elsewhere, the active query's server or one the user picks.
  'connection.environment': {
    title: 'Set Connection Environment…', category: 'Connection', icon: 'tag', keywords: ['environment', 'production', 'prod', 'staging', 'test', 'development', 'label', 'tag'],
    precondition: 'hasConnection && !documentBusy', unavailableHint: noServer, providers: both,
    menus: [
      { menu: 'query.connection', group: '2_change', order: 2, title: 'Environment…' },
      { menu: 'explorer.context', group: '0_connect', order: 5, title: 'Environment…', when: "explorerNode == 'server' && !explorerServerLost && !explorerMultiSelected" }
    ]
  },
  // An offline server's menu reconnects that target; elsewhere, the active query's target or one the user picks.
  'connection.reconnect': {
    title: 'Reconnect…', category: 'Connection', icon: 'plug', keywords: ['disconnected', 'lost', 'restart'], precondition: '(hasLostConnection || activeConnectionLost) && backendReady',
    unavailableHint: 'No server is disconnected.', providers: both, workspaces: bothWorkspaces,
    menus: [
      { menu: 'file', group: '0_connect', order: 3, mnemonic: 'r' }, { menu: 'query.connection', group: '1_connect', order: 4, mnemonic: 'r' },
      { menu: 'explorer.context', group: '0_connect', order: 3, mnemonic: 'r', when: 'explorerServerLost && !explorerMultiSelected' },
      { menu: 'explorer.tools', group: '0_connect', order: 2, mnemonic: 'n', when: 'explorerToolsLost' }
    ]
  },
  // Manual bulk reconnect: runs the bounded 2-at-a-time noninteractive pass for offline Explorer targets with resume intent.
  'connection.reconnectAll': {
    title: 'Reconnect All', category: 'Connection', icon: 'debug-restart', keywords: ['disconnected', 'lost', 'restart', 'bulk', 'servers', 'all'],
    precondition: 'hasReconnectableConnection && backendReady',
    unavailableHint: 'No disconnected servers are ready to reconnect automatically.', providers: both, workspaces: bothWorkspaces,
    menus: [
      { menu: 'file', group: '0_connect', order: 4, mnemonic: 't' },
      { menu: 'explorer.context', group: '0_connect', order: 4, mnemonic: 'e', when: "((explorerNode == 'server' && explorerServerLost) || explorerNode == 'background') && hasReconnectableConnection && !explorerMultiSelected" },
      { menu: 'explorer.tools', group: '0_connect', order: 3, when: 'hasReconnectableConnection' }
    ]
  },
  'connection.removeFromExplorer': {
    title: 'Remove from Explorer', category: 'Connection', icon: 'close', keywords: ['disconnected', 'remove', 'explorer'], precondition: 'hasLostConnection && !documentBusy',
    unavailableHint: 'No server is disconnected.',
    menus: [
      { menu: 'explorer.context', group: '0_connect', order: 5, mnemonic: 'o', when: 'explorerServerLost && !explorerMultiSelected' },
      { menu: 'explorer.tools', group: '0_connect', order: 4, mnemonic: 'v', when: 'explorerToolsLost' }
    ]
  },
  // Keep user shortcuts from earlier versions working while the visible action names Explorer membership precisely.
  'connection.removeLost': {
    title: 'Remove Lost Connection…', category: 'Connection', icon: 'close', palette: false, precondition: 'hasLostConnection && !documentBusy',
    unavailableHint: 'No server is disconnected.'
  },
  // Always available: it is also the way out of an unresponsive or failed backend.
  'backend.restart': { title: 'Restart SQL Backend…', category: 'Connection', icon: 'debug-restart', keywords: ['backend', 'restart', 'sidecar'], providers: both, workspaces: bothWorkspaces },
  // Object Explorer's commands act on the node a context menu was opened for, otherwise on the selected node (F5, the
  // toolbar, the palette). Refresh reloads the node (a leaf's parent); without a selection, or from the empty area, every server.
  'explorer.refresh': {
    title: 'Refresh', category: 'Object Explorer', icon: 'refresh', precondition: 'hasConnection', unavailableHint: noServer, methods: ['explorer.children'], providers: both,
    keybindings: [{ key: 'f5', when: "activePanel == 'explorer' && !inputFocus" }],
    menus: [
      { menu: 'explorer.context', group: '8_refresh', order: 1, mnemonic: 'f', when: '!explorerServerLost && !explorerMultiSelected && !explorerPinnedFolder' },
      { menu: 'explorer.tools', group: '1_tools', order: 3, mnemonic: 'h' }
    ]
  },
  // SSMS's Filter Settings for folders that list objects (Tables, Views, Databases, Logins…); the capped row's Enter opens it too.
  'explorer.filter': {
    title: 'Filter Settings…', category: 'Object Explorer', icon: 'filter', keywords: ['filter', 'narrow', 'search'], precondition: 'hasConnection', unavailableHint: 'Select a folder that can be filtered.',
    menus: [
      { menu: 'explorer.context', group: '3_filter', order: 1, mnemonic: 'i', when: 'explorerFolderFilterable' },
      { menu: 'explorer.tools', group: '1_tools', order: 2, mnemonic: 'i' }
    ]
  },
  // Focuses Object Explorer's search box, which searches the selected server's object index as Search Objects does, and
  // selects its text, so typing replaces it and End keeps it. Ctrl+Shift+F is SSMS's Find in Files, which Varia lacks;
  // Ctrl+F is the editor's Find everywhere but in the explorer pane, where it is this.
  'explorer.focusSearch': {
    providerContext: 'own',
    title: 'Search in Object Explorer', category: 'Object Explorer', icon: 'search', keywords: ['find', 'search', 'filter', 'quick', 'objects'], precondition: 'hasConnection', unavailableHint: noServer, methods: ['explorer.index', 'explorer.search'],
    keybindings: [{ key: 'mod+shift+f' }, { key: 'mod+f', when: "activePanel == 'explorer' && !inputFocus" }]
  },
  'explorer.removeFilter': {
    title: 'Remove Filter', category: 'Object Explorer', icon: 'clear-all', keywords: ['filter', 'clear'], precondition: 'hasConnection', unavailableHint: 'This folder has no filter.',
    // 'l', not 'v': the menu's mnemonics are checked across every placement at once, and Activity Monitor's 't' leaves
    // Environment… only its 'v' (tests/command-catalog.test.ts).
    menus: [{ menu: 'explorer.context', group: '3_filter', order: 3, mnemonic: 'l', when: 'explorerFolderFiltered' }]
  },
  // SSMS: right-click Integration Services Catalogs › Create Catalog… (S9a). The dialog says why a server cannot have one.
  'explorer.createCatalog': {
    title: 'Create Catalog…', category: 'Object Explorer', icon: 'database', keywords: ['ssis', 'ssisdb', 'integration', 'catalog', 'create'],
    precondition: "backendReady && explorerSelectionFolder == 'integrationServicesCatalogs'", unavailableHint: 'Select Integration Services Catalogs in Object Explorer.',
    menus: [{ menu: 'explorer.context', group: '0_new', order: 2, mnemonic: 't', when: "explorerNode == 'folder' && explorerFolder == 'integrationServicesCatalogs' && !explorerServerLost" }]
  },
  // SSMS: Security › New › Login…, and New Login… on the Logins folder and on a login (learn.microsoft.com: Create a login).
  // SQL Server and Managed Instance (D2e); the dialog says when the server lacks permission or SQL Server authentication.
  'explorer.newLogin': {
    title: 'New Login…', category: 'Object Explorer', icon: 'login', keywords: ['login', 'security', 'user', 'principal', 'create', 'password'],
    precondition: "backendReady && (explorerSelectionFolder == 'logins' || explorerSelectionFolder == 'serverSecurity' || explorerSelectionKind == 'login') && (explorerSelectionServerEngine == 'box' || explorerSelectionServerEngine == 'managedInstance')",
    unavailableHint: 'Select Security or Logins of a SQL Server or Managed Instance in Object Explorer.',
    menus: [
      { menu: 'explorer.context', group: '0_new', order: 1, mnemonic: 'n', when: "((explorerNode == 'folder' && explorerFolder == 'logins') || explorerNode == 'login') && !explorerServerLost && (explorerServerEngine == 'box' || explorerServerEngine == 'managedInstance')" }
    ]
  },
  // The same dialog as Security › New › Login…: a command of its own because macOS context menus show placements by command id,
  // so one command in both menus would show twice on Security. The palette has New Login… for both.
  'explorer.newLoginOnSecurity': {
    title: 'Login…', category: 'Object Explorer', icon: 'login', palette: false,
    precondition: "backendReady && explorerSelectionFolder == 'serverSecurity' && (explorerSelectionServerEngine == 'box' || explorerSelectionServerEngine == 'managedInstance')",
    unavailableHint: 'Select Security of a SQL Server or Managed Instance in Object Explorer.',
    menus: [{ menu: 'explorer.new', group: '1_security', order: 1, mnemonic: 'l', when: "explorerFolder == 'serverSecurity' && (explorerServerEngine == 'box' || explorerServerEngine == 'managedInstance')" }]
  },
  'explorer.stop': {
    title: 'Stop', category: 'Object Explorer', icon: 'debug-stop', keywords: ['cancel'], precondition: 'explorerLoading', unavailableHint: 'Nothing is loading.',
    menus: [{ menu: 'explorer.tools', group: '1_tools', order: 1, mnemonic: 'p' }]
  },
  // Server order, kept across restarts in the connection workspace; dragging a server row does the same (gestures.ts).
  // Enablement is the command's own `when` on its menu's server (a pinned shortcut's too), not the selection's context.
  'explorer.moveServerUp': {
    title: 'Move Up', category: 'Object Explorer', icon: 'arrow-up', keywords: ['reorder', 'order', 'sort', 'server', 'move'], providers: both,
    keybindings: [{ key: 'alt+up', when: 'explorerFocus && !textInputFocus' }],
    menus: [{ menu: 'explorer.context', group: '7_order', order: 1, mnemonic: 'u', when: "explorerNode == 'server' && !explorerMultiSelected" }]
  },
  'explorer.moveServerDown': {
    title: 'Move Down', category: 'Object Explorer', icon: 'arrow-down', keywords: ['reorder', 'order', 'sort', 'server', 'move'], providers: both,
    keybindings: [{ key: 'alt+down', when: 'explorerFocus && !textInputFocus' }],
    menus: [{ menu: 'explorer.context', group: '7_order', order: 2, mnemonic: 'w', when: "explorerNode == 'server' && !explorerMultiSelected" }]
  },
  'explorer.collapseAll': {
    title: 'Collapse All', category: 'Object Explorer', icon: 'collapse-all', precondition: 'hasConnection', unavailableHint: noServer, providers: both,
    menus: [{ menu: 'explorer.tools', group: '1_tools', order: 6, mnemonic: 'a' }]
  },
  // SSMS 2022's Group by Schema: the inline toolbar button, ⋯ menu, and palette flip the objectExplorer.groupBySchema setting.
  'explorer.groupBySchema': {
    title: 'Group by Schema', category: 'Object Explorer', icon: 'symbol-namespace', keywords: ['schema', 'group', 'folders', 'tree'], toggled: 'explorerGroupBySchema',
    menus: [{ menu: 'explorer.tools', group: '1_tools', order: 4, mnemonic: 'g' }]
  },
  // Object Explorer Pinned Objects (per server target) & Connection Folders.
  'explorer.pinObject': {
    title: 'Pin Object', category: 'Object Explorer', icon: 'pin', keywords: ['pin', 'to', 'server', 'favorites', 'star', 'bookmark', 'explorer'],
    precondition: 'hasConnection', unavailableHint: 'Select an object in Object Explorer to pin.', providers: both,
    menus: [{ menu: 'explorer.context', group: '7_favorites', order: 1, mnemonic: 'i', when: 'explorerNodePinnable && !explorerNodePinned && !explorerServerLost && !explorerMultiSelected' }]
  },
  'explorer.unpinObject': {
    title: 'Unpin Object', category: 'Object Explorer', icon: 'pinned', keywords: ['unpin', 'from', 'server', 'favorites', 'star', 'remove', 'explorer'],
    precondition: 'hasConnection', unavailableHint: 'Select a pinned object in Object Explorer.', providers: both,
    menus: [{ menu: 'explorer.context', group: '7_favorites', order: 1, mnemonic: 'i', when: 'explorerNodePinnable && explorerNodePinned && !explorerServerLost && !explorerMultiSelected' }]
  },
  'explorer.clearPinnedObjects': {
    title: 'Clear Pinned Objects', category: 'Object Explorer', icon: 'clear-all', keywords: ['unpin', 'clear', 'pinned', 'favorites', 'explorer'],
    precondition: 'hasConnection', unavailableHint: 'Select a server with pinned objects in Object Explorer.', providers: both,
    menus: [{ menu: 'explorer.context', group: '7_favorites', order: 2, mnemonic: 'c', when: 'explorerPinnedFolder && !explorerServerLost && !explorerMultiSelected' }]
  },
  'explorer.groupConnectionsByFolder': {
    title: 'Group Connections by Folder', category: 'Object Explorer', icon: 'folder-library', keywords: ['group', 'folders', 'connections', 'organize', 'tree'],
    toggled: 'explorerGroupConnectionsByFolder', providers: both,
    menus: [{ menu: 'explorer.tools', group: '1_tools', order: 5, mnemonic: 'f' }]
  },
  'explorer.connectFolder': {
    title: 'Connect Folder', category: 'Object Explorer', icon: 'plug', keywords: ['connect', 'folder', 'connections', 'servers', 'explorer'], palette: false,
    precondition: 'backendReady', unavailableHint: 'Select a Connection Folder in Object Explorer.', providers: both,
    menus: [{ menu: 'explorer.context', group: '0_connect', order: 1, mnemonic: 'c', when: 'explorerConnectionFolder' }]
  },
  'explorer.disconnectFolder': {
    title: 'Disconnect Folder', category: 'Object Explorer', icon: 'debug-disconnect', keywords: ['disconnect', 'folder', 'connections', 'servers', 'explorer'], palette: false,
    precondition: 'hasConnection', unavailableHint: 'Select a Connection Folder with connected servers in Object Explorer.', providers: both,
    menus: [{ menu: 'explorer.context', group: '0_connect', order: 2, mnemonic: 'd', when: 'explorerConnectionFolder' }]
  },
  'explorer.newQuery': {
    title: 'New Query', category: 'Object Explorer', icon: 'new-file', precondition: '!documentBusy', unavailableHint: 'Select a server or database in Object Explorer.', providers: both,
    menus: [
      { menu: 'explorer.context', group: '1_query', order: 2, mnemonic: 'q', when: "(explorerNode == 'server' && !explorerServerLost && !explorerMultiSelected) || explorerNode == 'database'" },
      // A BigQuery Search Objects result: a GoogleSQL query on its connection, in its dataset when that is in the billing project.
      { menu: 'search.hit.context', group: '1_query', order: 1, mnemonic: 'q', when: 'searchHitBigQuery' }
    ]
  },
  'explorer.newMultiServerQuery': {
    title: 'New Multi-Server Query', category: 'Object Explorer', icon: 'new-file', keywords: ['query', 'multi', 'server', 'servers'],
    precondition: 'hasConnection && !documentBusy', unavailableHint: 'Connect two or more servers of the same engine first.', providers: both,
    menus: [{ menu: 'explorer.context', group: '1_query', order: 11, mnemonic: 'm', when: "explorerNode == 'server' && !explorerServerLost && explorerMultiSelected" }]
  },
  'explorer.newCrossEngineQuery': {
    title: 'New Cross-Engine SELECT…', category: 'Object Explorer', icon: 'split-horizontal', keywords: ['cross', 'engine', 'sqlserver', 'bigquery', 'select', 'query'],
    precondition: 'hasConnection && !documentBusy', unavailableHint: 'Connect to a server first.', providers: both,
    menus: [{ menu: 'explorer.context', group: '1_query', order: 12, mnemonic: 'n', when: "explorerNode == 'server' && !explorerServerLost" }]
  },
  'explorer.refreshSelected': {
    title: 'Refresh Selected', category: 'Object Explorer', icon: 'refresh', keywords: ['refresh', 'reload', 'selected', 'multi'],
    precondition: 'hasConnection', unavailableHint: noServer, providers: both,
    menus: [{ menu: 'explorer.context', group: '7_multi', order: 1, mnemonic: 'r', when: "explorerNode == 'server' && !explorerServerLost && explorerMultiSelected" }]
  },
  'explorer.clearMultiSelect': {
    title: 'Clear Selection', category: 'Object Explorer', icon: 'clear-all', keywords: ['clear', 'deselect', 'selection', 'multi'],
    precondition: 'hasConnection', unavailableHint: noServer, providers: both,
    menus: [{ menu: 'explorer.context', group: '7_multi', order: 2, mnemonic: 'c', when: "explorerNode == 'server' && !explorerServerLost && explorerMultiSelected" }]
  },
  'explorer.disconnectSelected': {
    title: 'Disconnect Selected', category: 'Object Explorer', icon: 'debug-disconnect', keywords: ['disconnect', 'selected', 'multi', 'server'],
    precondition: 'hasConnection && !documentBusy', unavailableHint: noServer, providers: both,
    menus: [{ menu: 'explorer.context', group: '7_multidisconnect', order: 1, mnemonic: 'd', when: "explorerNode == 'server' && !explorerServerLost && explorerMultiSelected" }]
  },
  'explorer.selectAllSqlServers': {
    title: 'Select All SQL Servers', category: 'Object Explorer', keywords: ['select', 'all', 'sql', 'servers', 'multi'],
    precondition: 'hasConnection', unavailableHint: noServer, providers: ['sqlserver'], providerContext: 'own',
    menus: [{ menu: 'explorer.context', group: '7_select', order: 1, mnemonic: 's', when: "explorerNode == 'server' && !explorerServerLost && !explorerMultiSelected && explorerProvider == 'sqlserver' && explorerSameEngineMultiple" }]
  },
  'explorer.selectAllBigQueryProjects': {
    title: 'Select All BigQuery Projects', category: 'Object Explorer', keywords: ['select', 'all', 'bigquery', 'projects', 'multi'],
    precondition: 'hasConnection', unavailableHint: noServer, providers: ['bigquery'], providerContext: 'own',
    menus: [{ menu: 'explorer.context', group: '7_select', order: 2, mnemonic: 's', when: "explorerNode == 'server' && !explorerServerLost && !explorerMultiSelected && explorerProvider == 'bigquery' && explorerSameEngineMultiple" }]
  },
  // Select Top 1000 Rows, Rename and Delete: generated from src/shared/actions/catalog.ts. Each acts on its menu's node,
  // else the selection; explorer.selectTopRows keeps PR4's id.
  ...actionCommandEntries(),
  // The Database Properties document's verbs (Apply, Discard, Refresh, Stop): also from src/shared/actions/catalog.ts.
  ...propertiesCommandEntries(),
  ...tablePropertiesCommandEntries(),
  // Databases › New Database…, and the New Database document's verbs (OK, Cancel, Stop): also from src/shared/actions/catalog.ts.
  ...serverActionCommandEntries(),
  ...newDatabaseCommandEntries(),
  // The Restore Database document's verbs (Restore, Stop, Refresh): also from src/shared/actions/catalog.ts.
  ...restoreCommandEntries(),
  // New › Table… and the table designer's commands: generated from src/shared/designer/catalog.ts.
  ...designerCommandEntries(),
  // The Integration Services Operations document: its presets on the SSISDB node and View, and its own commands, generated
  // from src/shared/ssis/operations.ts.
  ...operationsCommandEntries(),
  // The Integration Services document's drill-down (AG-13): Open on an execution's row, Back and Forward, and a package node's Executions and Last Execution, from src/shared/ssis/execution.ts.
  ...executionCommandEntries(),
  // SQL Server Agent's Job Activity Monitor (AG-3): the monitor and its verbs, generated from src/shared/agent/jobs.ts.
  ...jobActivityCommandEntries(),
  // SQL Server Agent's Fleet Job Activity Monitor and Maintenance Suspend (QOL-19), from src/shared/agent/fleet.ts.
  ...fleetJobActivityCommandEntries(),
  // Job categories: Change Category… and Object Explorer's Filter by category, from src/shared/agent/categories.ts.
  ...jobCategoryCommandEntries(),
  // The SQL Server Agent job document (AG-6a): Open Job, New Job and the document's verbs, from src/shared/actions/agent-job.ts.
  ...agentJobCommandEntries(),
  // The alert and operator documents and the Operators and notifications grid (AG-7): from src/shared/actions/agent-alert.ts and agent-operator.ts.
  ...agentAlertCommandEntries(),
  ...agentOperatorCommandEntries(),
  // The SQL Server Agent proxy and credential documents (AG-8b), from src/shared/actions/agent-proxy.ts.
  ...agentProxyCommandEntries(),
  ...logViewerCommandEntries(),
  // The Agent error logs in the Log File Viewer (AG-5b): View Agent Log and Recycle, from src/shared/agent/error-log.ts.
  ...errorLogCommandEntries(),
  // BigQuery Job History: the document on a connection's and billing project's menus and in the palette, and its row
  // actions, generated from src/shared/bigquery/history-catalog.ts.
  ...jobHistoryCommandEntries(),
  // The Schedules document (AG-6c): Manage Schedules, New Schedule… and the document's verbs, from src/shared/actions/agent-schedule.ts.
  ...agentScheduleCommandEntries(),
  // Create Job Like This (AG-6e): from src/shared/agent/create-from.ts.
  ...createFromCommandEntries(),
  // Cross-Server Job Compare & Copy Job to Server (QOL-20): from src/shared/agent/job-promote.ts.
  ...jobPromoteCommandEntries(),
  // SQL Server Agent's overview and health checks (AG-15).
  ...agentOverviewCommandEntries(),
  // Script as › <verb> To › <destination>: 30 commands generated from src/shared/scripting/catalog.ts, which keep the
  // table menu's explorer.scriptCreateTo* ids. Each acts on its menu's node, else the selection.
  ...scriptCommandEntries(),
  // The SSIS Catalog's verbs on its tree nodes (Properties) and the properties documents' Refresh: generated from
  // src/shared/ssis/catalog.ts. Each verb acts on its menu's node, else the selection.
  ...ssisCommandEntries(),
  // SSISDB's Properties (Catalog Properties) and its document's Refresh, Discard Changes and Apply: src/shared/ssis/catalog-properties.ts.
  ...catalogPropertiesCommandEntries(),
  // The palette's way in: a quick pick of the enabled verbs and destinations for the selected node.
  'explorer.scriptAs': {
    title: 'Script As…', category: 'Object Explorer', icon: 'file-code', keywords: ['script', 'create', 'alter', 'drop', 'select', 'insert', 'update', 'delete', 'execute'], methods: ['scripting.script'], providers: both,
    precondition: "backendReady && explorerScriptTitle != ''", unavailableHint: scriptUnavailableHint
  },
  // 1-Click Object / Schema Diff across connected servers and databases (QOL-14).
  'explorer.compareWith': {
    title: 'Compare With…', category: 'Object Explorer', icon: 'git-compare', keywords: ['compare', 'diff', 'schema', 'object', 'ddl', 'server', 'database'], methods: ['scripting.script'], providers: both,
    precondition: "backendReady && explorerScriptCreate == 'enabled'", unavailableHint: 'Select a scriptable object in Object Explorer to compare.',
    menus: [
      { menu: 'explorer.context', group: '2_script', order: 3, mnemonic: 'c', when: "explorerScriptCreate == 'enabled' && explorerNode != 'background' && explorerNode != 'agentJob' && !explorerMultiSelected && !explorerServerLost" },
      { menu: 'search.hit.context', group: '2_script', order: 2, mnemonic: 'm', when: "explorerScriptCreate == 'enabled' && explorerSelectionKind != 'agentJob'" }
    ]
  },
  // SSMS's Modify: ALTER to a new query window, for modules and triggers.
  'explorer.modify': {
    title: 'Modify', category: 'Object Explorer', icon: 'edit', precondition: "backendReady && explorerSelectionModifiable && explorerScriptAlter == 'enabled' && !documentBusy",
    unavailableHint: 'Select a stored procedure, function, or trigger.',
    menus: [
      { menu: 'explorer.context', group: '1_query', order: 4, mnemonic: 'y', when: "explorerSelectionModifiable && explorerNode != 'background' && !explorerMultiSelected" },
      { menu: 'search.hit.context', group: '1_query', order: 4, mnemonic: 'y', when: 'explorerSelectionModifiable' }
    ]
  },
  'explorer.cancelScripting': { title: 'Cancel Scripting', category: 'Object Explorer', icon: 'debug-stop', keywords: ['script', 'stop'], precondition: 'scriptingRunning', unavailableHint: 'Nothing is being scripted.' },
  // Peek: the object's definition and properties in a card beside its row (src/shared/explorer/peek.ts). Space on the selected
  // row opens it too, except while type-ahead collects a name with spaces; Ctrl+hover (⌘ on macOS) is the tree's own.
  'explorer.peek': {
    title: 'Peek', category: 'Object Explorer', icon: 'eye', keywords: ['definition', 'properties', 'preview', 'describe'], providers: both,
    precondition: 'backendReady && explorerSelectionPeekable',
    unavailableHint: 'Select an object Peek describes: a SQL Server table, view, procedure, function, index, key, constraint, trigger, database, login, synonym, sequence or type, or a BigQuery table, view, routine or dataset.',
    keybindings: [{ key: 'alt+f12', when: "activePanel == 'explorer' && !inputFocus && !searchHitsFocus" }, { key: 'space', when: 'explorerFocus && !textInputFocus && !explorerTypeAhead && !explorerServerFocus' }],
    menus: [{ menu: 'explorer.context', group: '1_query', order: 7, mnemonic: 'k', when: 'explorerNodePeekable && !explorerServerLost' }]
  },
  'explorer.toggleMultiSelect': {
    title: 'Toggle Server Selection', category: 'Object Explorer', keywords: ['select', 'multi', 'server', 'connection', 'toggle'], providers: both,
    precondition: 'explorerHasSelection', unavailableHint: 'Select a connected server in Object Explorer.',
    keybindings: [{ key: 'space', when: 'explorerFocus && !textInputFocus && !explorerTypeAhead && explorerServerFocus' }, { win: 'ctrl+space', linux: 'ctrl+space', when: 'explorerFocus && !textInputFocus' }]
  },
  // Peek promoted to a document tab, with more room: the card's object while the card is open, otherwise the selection. A
  // Ctrl+click (⌘-click on macOS) on a row opens one too (gestures.ts, explorer.openPeekTab).
  'explorer.openPeekTab': {
    providerContext: 'own', providers: both,
    title: 'Open Peek as Tab', category: 'Object Explorer', icon: 'link-external', keywords: ['peek', 'definition', 'properties', 'preview', 'document', 'promote'],
    // The open card, else the menu's or Ctrl+click's row, else the selection: the handler's own condition says which applies.
    precondition: 'backendReady',
    unavailableHint: 'Peek or select an object Peek describes, such as a table, view, procedure, routine, dataset, index or login.',
    // Not in the card's grid, whose keys stay the results grid's.
    keybindings: [{ key: 'mod+enter', when: 'peekFocus && !outputGridFocus' }, { key: 'mod+enter', when: "activePanel == 'explorer' && !inputFocus && !searchHitsFocus" }]
  },
  // SSMS's View Dependencies: a dialog whose tree lists the objects that depend on the object, or those it depends on, one
  // level read at a time (src/shared/explorer/dependencies.ts). Peek's Dependencies tab is the quick look; this is the deep view.
  'explorer.viewDependencies': {
    title: 'View Dependencies', category: 'Object Explorer', icon: 'references', keywords: ['dependencies', 'depends', 'references', 'uses', 'impact'], methods: ['explorer.dependencies'],
    precondition: 'backendReady && explorerSelectionDependencies',
    unavailableHint: 'Select a table, view, procedure, function, trigger, synonym, sequence, or type.',
    menus: [{ menu: 'explorer.context', group: '2_script', order: 2, mnemonic: 'd', when: 'explorerNodeDependencies && !explorerServerLost' }]
  },
  // The Peek card's or the active Peek tab's Refresh: it reads the object again, its script and its preview rows included.
  'peek.refresh': {
    providerContext: 'own', providers: both,
    title: 'Refresh Peek', category: 'Object Explorer', icon: 'refresh',
    // The card has no state key of its own: the handler's condition asks whether one is open.
    precondition: 'backendReady', unavailableHint: 'Open Peek first.',
    keybindings: [{ key: 'f5', when: 'peekFocus || peekTabFocus' }]
  },
  // BigQuery's Preview Rows (docs/bigquery.md): a table's first 1,000 rows through tabledata.list, which is free and runs no
  // job, into a new query tab whose text is the SELECT it stands for. Views and external tables offer Script As › SELECT.
  'explorer.previewRows': {
    title: 'Preview Rows', category: 'Object Explorer', icon: 'table', keywords: ['bigquery', 'preview', 'rows', 'tabledata', 'free', 'top'], methods: ['query.execute'], providers: ['bigquery'],
    precondition: "backendReady && explorerSelectionKind == 'bqTable' && !documentBusy", unavailableHint: 'Select a BigQuery table in Object Explorer.',
    menus: [
      { menu: 'explorer.context', group: '1_query', order: 1, mnemonic: 'w', when: "explorerNode == 'bqTable' && !explorerServerLost" },
      { menu: 'search.hit.context', group: '1_query', order: 2, mnemonic: 'p', when: "explorerSelectionKind == 'bqTable'" }
    ]
  },
  // BigQuery Time Travel (`FOR SYSTEM_TIME AS OF`): Query at Point in Time or Restore / Clone at Time into a new query tab.
  'explorer.bigQueryTimeTravelQuery': {
    title: 'Query at Point in Time…', category: 'Object Explorer', icon: 'history', keywords: ['bigquery', 'timetravel', 'time', 'travel', 'snapshot', 'history'], providers: ['bigquery'],
    precondition: "backendReady && explorerSelectionKind == 'bqTable' && !documentBusy", unavailableHint: 'Select a BigQuery table in Object Explorer.',
    menus: [{ menu: 'explorer.context', group: '1_query', order: 4, mnemonic: 't', when: "explorerNode == 'bqTable' && !explorerServerLost" }]
  },
  'explorer.bigQueryTimeTravelClone': {
    title: 'Restore / Clone at Time…', category: 'Object Explorer', icon: 'discard', keywords: ['bigquery', 'timetravel', 'clone', 'restore', 'time', 'recover'], providers: ['bigquery'],
    precondition: "backendReady && explorerSelectionKind == 'bqTable' && !documentBusy", unavailableHint: 'Select a BigQuery table in Object Explorer.',
    menus: [{ menu: 'explorer.context', group: '1_query', order: 5, mnemonic: 'l', when: "explorerNode == 'bqTable' && !explorerServerLost" }]
  },
  // Zero-requery Save Results to BigQuery Table… (free copy job from unexpired query destination table).
  'bigquery.saveResultsToTable': {
    title: 'Save Results to BigQuery Table…', category: 'BigQuery', icon: 'save-as', keywords: ['bigquery', 'save', 'table', 'copy', 'materialize', 'destination', 'results'],
    methods: ['bigquery.copyToTable'], providers: ['bigquery'],
    precondition: 'backendReady && hasResults', unavailableHint: 'Run a BigQuery query first to save its results to a table.',
    menus: [{ menu: 'output.tools', group: '6_export', order: 2, mnemonic: 'q', when: 'outputToolsBigQuery' }]
  },
  // BigQuery's Properties: a table-like object's, routine's or dataset's free metadata in a read-only document tab.
  'explorer.bigQueryProperties': {
    title: 'BigQuery Properties', category: 'Object Explorer', icon: 'settings-gear', keywords: ['bigquery', 'properties', 'details', 'size', 'partitioning', 'clustering', 'routine', 'dataset'], methods: ['bigquery.properties'], providers: ['bigquery'],
    precondition: 'backendReady && explorerSelectionPeekable',
    unavailableHint: 'Select a BigQuery dataset, table, view, or routine in Object Explorer.',
    menus: [{ menu: 'explorer.context', group: '9_properties', order: 2, title: 'Properties', mnemonic: 'r', when: "(explorerNode == 'bqTable' || explorerNode == 'bqView' || explorerNode == 'bqMaterializedView' || explorerNode == 'bqExternalTable' || explorerNode == 'bqRoutine' || explorerNode == 'bqDataset') && !explorerServerLost" }]
  },
  // BigQuery Starred Projects: per-principal pinned projects in Object Explorer (separate from connection identity).
  'bigquery.starProjectPrompt': {
    title: 'Star a Project…', category: 'BigQuery', icon: 'star-empty', keywords: ['bigquery', 'star', 'project', 'explorer', 'pin', 'add'],
    precondition: 'backendReady && hasConnection', unavailableHint: 'Connect to BigQuery first.', providers: ['bigquery'], methods: ['bigquery.connectionProjects'], providerContext: 'own',
    menus: [{ menu: 'explorer.context', group: '1_query', order: 8, title: 'Star a Project…', mnemonic: 'p', when: "explorerNode == 'server' && explorerProvider == 'bigquery' && !explorerServerLost && !explorerMultiSelected" }]
  },
  'bigquery.starProject': {
    title: 'Star Project', category: 'Object Explorer', icon: 'star-empty', keywords: ['bigquery', 'star', 'project', 'explorer', 'pin'],
    precondition: 'hasConnection',
    unavailableHint: 'Select an unstarred BigQuery project in Object Explorer.', providers: ['bigquery'],
    menus: [{ menu: 'explorer.context', group: '1_query', order: 9, title: 'Star Project', mnemonic: 's', when: "explorerNode == 'bqProject' && explorerBigQueryProjectRole == 'session' && !explorerServerLost" }]
  },
  'bigquery.unstarProject': {
    title: 'Unstar Project', category: 'Object Explorer', icon: 'star-full', keywords: ['bigquery', 'unstar', 'project', 'explorer', 'unpin'],
    precondition: 'hasConnection',
    unavailableHint: 'Select a starred BigQuery project in Object Explorer.', providers: ['bigquery'],
    menus: [{ menu: 'explorer.context', group: '1_query', order: 9, title: 'Unstar Project', mnemonic: 'u', when: "explorerNode == 'bqProject' && explorerBigQueryProjectRole == 'starred' && !explorerServerLost" }]
  },
  'bigquery.removeSessionProject': {
    title: 'Remove Project from Explorer', category: 'Object Explorer', icon: 'close', keywords: ['bigquery', 'remove', 'session', 'project', 'explorer', 'hide'],
    precondition: 'hasConnection',
    unavailableHint: 'Select an unstarred session BigQuery project in Object Explorer.', providers: ['bigquery'],
    menus: [{ menu: 'explorer.context', group: '1_query', order: 10, title: 'Remove from Explorer', mnemonic: 'e', when: "explorerNode == 'bqProject' && explorerBigQueryProjectRole == 'session' && !explorerServerLost" }]
  },
  'explorer.copyName': {
    title: 'Copy Name', category: 'Object Explorer', icon: 'copy', precondition: 'hasConnection', unavailableHint: 'Select an object that has a name.', providers: both,
    menus: [{ menu: 'explorer.context', group: '5_copy', order: 1, mnemonic: 'a', when: "((explorerNode != 'background' && explorerNode != 'folder' && !explorerNodeNameless && !explorerServerLost) || explorerFolderInsertable) && !explorerMultiSelected" }]
  },
  'query.changeConnection': {
    title: 'Change Connection…', category: 'Query', icon: 'server', precondition: 'hasActiveDocument && activeDocumentIsQuery && !queryRunning && !documentBusy && !activeDocumentIsMultiServer', providers: both,
    menus: [{ menu: 'query.connection', group: '2_change', order: 1, mnemonic: 'h' }]
  },
  'query.disconnect': {
    title: 'Disconnect', category: 'Query', icon: 'debug-disconnect', precondition: 'activeDocumentIsQuery && activeDocumentConnected && !queryRunning && !documentBusy && !activeDocumentIsMultiServer', providers: both,
    unavailableHint: 'This query is not connected.', menus: [{ menu: 'query.connection', group: '1_connect', order: 2, mnemonic: 'd' }]
  },
  'query.disconnectAll': {
    title: 'Disconnect All Queries', category: 'Query', precondition: 'anyDocumentConnected && !documentBusy', unavailableHint: 'No query is connected.', providers: both,
    menus: [{ menu: 'query.connection', group: '1_connect', order: 3, mnemonic: 'a' }]
  },
  'query.changeDatabase': {
    title: 'Change Database…', category: 'Query', icon: 'database', keywords: ['use', 'catalog'], methods: ['databases.list'], providers: both,
    precondition: 'activeDocumentIsQuery && activeDocumentConnected && !queryRunning && !documentBusy && !activeDocumentIsMultiServer', unavailableHint: 'Connect this query to a server first.',
    // SSMS's Change Database key; Ctrl/⌘+K Ctrl/⌘+U in editor text still reaches Monaco (the dispatcher passes the chord through).
    keybindings: [{ key: 'mod+u' }], menus: [{ menu: 'query', group: '0_connection', order: 2, mnemonic: 'd' }]
  },
  'document.next': {
    title: 'Next Query', category: 'View', precondition: 'multipleDocuments', unavailableHint: secondQuery, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'ctrl+tab', allowRepeat: true }, { win: 'ctrl+pagedown', linux: 'ctrl+pagedown', when: '!resultsFocus || !multipleResults', allowRepeat: true }],
    menus: [{ menu: 'window', group: '2_documents', order: 1, mnemonic: 'n' }]
  },
  'document.previous': {
    title: 'Previous Query', category: 'View', precondition: 'multipleDocuments', unavailableHint: secondQuery, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'ctrl+shift+tab', allowRepeat: true }, { win: 'ctrl+pageup', linux: 'ctrl+pageup', when: '!resultsFocus || !multipleResults', allowRepeat: true }],
    menus: [{ menu: 'window', group: '2_documents', order: 2, mnemonic: 'p' }]
  },
  // A browser's Ctrl+1 to Ctrl+9 (⌘ on macOS): the document tab at that place in tab order, Ctrl+9 the last. In the Results pane,
  // while its query has two or more results, the same keys pick results (output.goToResult*); inside an object inspector they
  // pick sections (inspector.goToTab*). Browser tab keys took them from SSMS's query shortcuts (Ctrl+1 sp_who,
  // Ctrl+2 sp_lock), whose procedures are palette commands instead (query.newSpWho and the others beside file.new).
  'document.goToQuery1': {
    title: 'Go to Query 1', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+1', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'document.goToQuery2': {
    title: 'Go to Query 2', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+2', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'document.goToQuery3': {
    title: 'Go to Query 3', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+3', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'document.goToQuery4': {
    title: 'Go to Query 4', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+4', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'document.goToQuery5': {
    title: 'Go to Query 5', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+5', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'document.goToQuery6': {
    title: 'Go to Query 6', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+6', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'document.goToQuery7': {
    title: 'Go to Query 7', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+7', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'document.goToQuery8': {
    title: 'Go to Query 8', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+8', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'document.goToLastQuery': {
    title: 'Go to Last Query', category: 'View', keywords: ['tab', 'query', 'editor', 'jump', 'switch', 'end'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+9', when: '(!resultsFocus || !multipleResults) && !objectInspectorFocus' }]
  },
  'inspector.goToTab1': {
    title: 'Go to Inspector Section 1', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch'], providers: both,
    keybindings: [{ key: 'mod+1', when: 'objectInspectorFocus' }]
  },
  'inspector.goToTab2': {
    title: 'Go to Inspector Section 2', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch'], providers: both,
    keybindings: [{ key: 'mod+2', when: 'objectInspectorFocus' }]
  },
  'inspector.goToTab3': {
    title: 'Go to Inspector Section 3', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch'], providers: both,
    keybindings: [{ key: 'mod+3', when: 'objectInspectorFocus' }]
  },
  'inspector.goToTab4': {
    title: 'Go to Inspector Section 4', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch'], providers: both,
    keybindings: [{ key: 'mod+4', when: 'objectInspectorFocus' }]
  },
  'inspector.goToTab5': {
    title: 'Go to Inspector Section 5', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch'], providers: both,
    keybindings: [{ key: 'mod+5', when: 'objectInspectorFocus' }]
  },
  'inspector.goToTab6': {
    title: 'Go to Inspector Section 6', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch'], providers: both,
    keybindings: [{ key: 'mod+6', when: 'objectInspectorFocus' }]
  },
  'inspector.goToTab7': {
    title: 'Go to Inspector Section 7', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch'], providers: both,
    keybindings: [{ key: 'mod+7', when: 'objectInspectorFocus' }]
  },
  'inspector.goToTab8': {
    title: 'Go to Inspector Section 8', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch'], providers: both,
    keybindings: [{ key: 'mod+8', when: 'objectInspectorFocus' }]
  },
  'inspector.goToLastTab': {
    title: 'Go to Last Inspector Section', category: 'View', palette: false, keywords: ['inspector', 'properties', 'peek', 'section', 'tab', 'jump', 'switch', 'end'], providers: both,
    keybindings: [{ key: 'mod+9', when: 'objectInspectorFocus' }]
  },
  // Pin/unpin the target or active document tab in its editor group.
  'document.pin': {
    title: 'Pin Tab', category: 'View', icon: 'pin', keywords: ['pin', 'unpin', 'tab', 'shelf'], precondition: 'hasActiveDocument && !documentBusy', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'documentTab.context', group: '4_move', order: 1 }]
  },
  // VS Code's Move Editor Left/Right keys; the document tab menu's items move the tab it was opened for.
  'document.moveLeft': {
    title: 'Move Query Left', category: 'View', keywords: ['reorder', 'tab'], precondition: 'multipleDocuments', unavailableHint: secondQuery, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'ctrl+shift+pageup', allowRepeat: true }],
    menus: [{ menu: 'documentTab.context', group: '4_move', order: 2, title: 'Move Left', mnemonic: 'e' }]
  },
  'document.moveRight': {
    title: 'Move Query Right', category: 'View', keywords: ['reorder', 'tab'], precondition: 'multipleDocuments', unavailableHint: secondQuery, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'ctrl+shift+pagedown', allowRepeat: true }],
    menus: [{ menu: 'documentTab.context', group: '4_move', order: 3, title: 'Move Right', mnemonic: 'r' }]
  },
  // Names a tab without saving a file; hot exit keeps the name. F2 on a focused tab, as on a file in VS Code's explorer.
  'document.rename': {
    title: 'Rename Tab…', category: 'View', keywords: ['rename', 'tab', 'name', 'title', 'label'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'f2', when: 'documentTabFocus && !inputFocus' }],
    menus: [{ menu: 'documentTab.context', group: '4_move', order: 4, mnemonic: 'n' }]
  },
  // VS Code's editor groups (docs/editor-groups.md) and its keys (not Ctrl+1 to Ctrl+9, which pick document tabs as a browser's do).
  // A document shows in one group at a time, so splitting moves it into the new group; its handler also needs another tab
  // in the document's own group, and says so. The tab menu acts on its tab.
  'editor.splitRight': {
    title: 'Split Editor Right', category: 'View', icon: 'split-horizontal', keywords: ['group', 'side', 'tab', 'move'], precondition: 'multipleDocuments', unavailableHint: secondQuery, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+\\' }],
    menus: [{ menu: 'window', group: '2_groups', order: 1, mnemonic: 'i' }, { menu: 'documentTab.context', group: '5_groups', order: 1, title: 'Split Right', mnemonic: 'i' }]
  },
  'editor.splitDown': {
    title: 'Split Editor Down', category: 'View', icon: 'split-vertical', keywords: ['group', 'below', 'tab', 'move'], precondition: 'multipleDocuments', unavailableHint: secondQuery, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+k mod+\\', native: true, bridge: true }],
    menus: [{ menu: 'window', group: '2_groups', order: 2, mnemonic: 'w' }, { menu: 'documentTab.context', group: '5_groups', order: 2, title: 'Split Down', mnemonic: 'w' }]
  },
  'editor.moveToNextGroup': {
    title: 'Move Editor into Next Group', category: 'View', keywords: ['group', 'split', 'tab'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ win: 'ctrl+alt+right', linux: 'ctrl+alt+right', mac: 'ctrl+mod+right' }],
    menus: [{ menu: 'documentTab.context', group: '5_groups', order: 3, title: 'Move to Next Group', mnemonic: 'x' }]
  },
  'editor.moveToPreviousGroup': {
    title: 'Move Editor into Previous Group', category: 'View', keywords: ['group', 'split', 'tab'], precondition: 'multipleEditorGroups', unavailableHint: 'Split the editor first.', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ win: 'ctrl+alt+left', linux: 'ctrl+alt+left', mac: 'ctrl+mod+left' }],
    menus: [{ menu: 'documentTab.context', group: '5_groups', order: 4, title: 'Move to Previous Group', mnemonic: 'v' }]
  },
  'editor.focusNextGroup': {
    title: 'Focus Next Editor Group', category: 'View', keywords: ['group', 'split'], precondition: 'multipleEditorGroups', unavailableHint: 'Split the editor first.', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+k mod+right', native: true, bridge: true }]
  },
  'editor.focusPreviousGroup': {
    title: 'Focus Previous Editor Group', category: 'View', keywords: ['group', 'split'], precondition: 'multipleEditorGroups', unavailableHint: 'Split the editor first.', providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+k mod+left', native: true, bridge: true }]
  },
  'editor.joinGroups': {
    title: 'Join All Editor Groups', category: 'View', keywords: ['group', 'split', 'merge', 'unsplit'], precondition: 'multipleEditorGroups', unavailableHint: 'Split the editor first.', providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'window', group: '2_groups', order: 3, mnemonic: 'j' }]
  },
  'editor.increaseTabRows': {
    title: 'Increase Tab Stack Height', category: 'View', keywords: ['tab', 'rows', 'shelf', 'stack'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'documentTab.context', group: '4_stack', order: 1, mnemonic: 'h' }]
  },
  'editor.decreaseTabRows': {
    title: 'Decrease Tab Stack Height', category: 'View', keywords: ['tab', 'rows', 'shelf', 'stack'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'documentTab.context', group: '4_stack', order: 2, mnemonic: 't' }]
  },
  'editor.moveToNewWindow': {
    title: 'Move Editor into New Window', category: 'View', icon: 'window', keywords: ['popout', 'window', 'undock', 'detach', 'tab', 'float'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'documentTab.context', group: '5_groups', order: 5, title: 'Move into New Window', mnemonic: 'm' }]
  },
  'editor.moveToMainWindow': {
    title: 'Move Editor Back into Main Window', category: 'View', icon: 'window-return', keywords: ['popout', 'window', 'dock', 'return', 'tab'], precondition: 'hasActiveDocument', unavailableHint: openFirst, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'documentTab.context', group: '5_groups', order: 6, title: 'Move Back into Main Window', mnemonic: 'k', when: 'documentTabPopout' }]
  },
  'editor.activateQueryHint': {
    title: 'Activate Query Hint', category: 'View', palette: false, providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer'
  },
  'editor.describeOutputSchema': {
    title: 'Describe Output Schema…', category: 'Query', keywords: ['codelens', 'query', 'hints', 'types', 'metadata'],
    providers: ['sqlserver'], precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer',
    unavailableHint: 'Connect a single SQL Server query, clear the selection and enable Describe output schema under Query Hints.'
  },
  'editor.inspectQueryHints': {
    title: 'Inspect Query Hints', category: 'View', keywords: ['codelens', 'inlay', 'inline', 'types'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Open a single-target query and enable Query Hints in Options.',
    menus: [{ menu: 'editor.queryHints', group: '1_inspect', order: 1, title: 'Inspect Query Hints', mnemonic: 'i' }]
  },
  'editor.showQueryHints': {
    title: 'Show Query Hints Now', category: 'View', keywords: ['codelens', 'inlay', 'inline', 'types'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Open a single-target query and enable Query Hints in Options.',
    menus: [{ menu: 'editor.queryHints', group: '1_inspect', order: 2, title: 'Show Hints Now', mnemonic: 's' }]
  },
  'editor.previewQueryCte': {
    title: 'Preview CTE at Caret', category: 'View', keywords: ['query', 'hints', 'common', 'table', 'expression', 'review'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Show query hints and place the caret in a supported CTE definition.',
    menus: [{ menu: 'editor.queryHints', group: '1_inspect', order: 3, title: 'Preview CTE at Caret', mnemonic: 'e' }]
  },
  'editor.traceQueryColumn': {
    title: 'Trace Query Column', category: 'View', keywords: ['codelens', 'query', 'hints', 'lineage', 'insert', 'union'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Select a column in a single-target query and enable tracing in Query Hints.',
    menus: [{ menu: 'editor.queryHints', group: '1_trace', order: 1, title: 'Trace Query Column', mnemonic: 'a' }]
  },
  'editor.inspectQueryTrace': {
    title: 'Inspect Column Trace…', category: 'View', keywords: ['codelens', 'query', 'hints', 'lineage', 'insert', 'union'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Select a column in a single-target query and enable tracing in Query Hints.',
    menus: [{ menu: 'editor.queryHints', group: '1_trace', order: 2, title: 'Inspect Column Trace…', mnemonic: 'o' }]
  },
  'editor.nextQueryTrace': {
    title: 'Next Trace Hop', category: 'View', keywords: ['codelens', 'query', 'hints', 'lineage', 'insert', 'union'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Trace a query column first.',
    menus: [{ menu: 'editor.queryHints', group: '1_trace', order: 3, title: 'Next Trace Hop', mnemonic: 'n' }]
  },
  'editor.previousQueryTrace': {
    title: 'Previous Trace Hop', category: 'View', keywords: ['codelens', 'query', 'hints', 'lineage', 'insert', 'union'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Trace a query column first.',
    menus: [{ menu: 'editor.queryHints', group: '1_trace', order: 4, title: 'Previous Trace Hop', mnemonic: 'p' }]
  },
  'editor.returnQueryTrace': {
    title: 'Return to Trace Origin', category: 'View', keywords: ['codelens', 'query', 'hints', 'lineage', 'insert', 'union'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Trace a query column first.',
    menus: [{ menu: 'editor.queryHints', group: '1_trace', order: 5, title: 'Return to Trace Origin', mnemonic: 'g' }]
  },
  'editor.clearQueryTrace': {
    title: 'Clear Column Trace', category: 'View', keywords: ['codelens', 'query', 'hints', 'lineage', 'insert', 'union'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Trace a query column first.',
    menus: [{ menu: 'editor.queryHints', group: '1_trace', order: 6, title: 'Clear Column Trace', mnemonic: 'l' }]
  },
  'editor.toggleQueryHints': {
    title: 'Toggle Query Hints for This Tab', category: 'View', keywords: ['codelens', 'inlay', 'inline', 'types'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Open a single-target query and enable Query Hints in Options.',
    menus: [{ menu: 'editor.queryHints', group: '2_tab', order: 3, title: 'Toggle Hints for This Tab', mnemonic: 't' }]
  },
  'editor.setQueryHintMode': {
    title: 'Set Query Hint Visibility for This Tab…', category: 'View', keywords: ['codelens', 'inlay', 'inline', 'types'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Open a single-target query and enable Query Hints in Options.',
    menus: [{ menu: 'editor.queryHints', group: '2_tab', order: 4, title: 'Set Visibility for This Tab…', mnemonic: 'v' }]
  },
  'editor.hideQueryHint': {
    title: 'Hide This Kind of Query Hint…', category: 'View', keywords: ['codelens', 'inlay', 'inline', 'types'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Open a single-target query and enable Query Hints in Options.',
    menus: [{ menu: 'editor.queryHints', group: '2_tab', order: 5, title: 'Hide This Kind…', mnemonic: 'h' }]
  },
  'editor.resetQueryHints': {
    title: 'Restore Query Hint Defaults for This Tab', category: 'View', keywords: ['codelens', 'inlay', 'inline', 'types'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Open a single-target query and enable Query Hints in Options.',
    menus: [{ menu: 'editor.queryHints', group: '2_tab', order: 6, title: 'Restore Inherited Visibility', mnemonic: 'r' }]
  },
  'editor.configureQueryHint': {
    title: 'Configure Query Hint…', category: 'View', keywords: ['codelens', 'inlay', 'inline', 'types'], providers: both,
    precondition: 'activeDocumentIsQuery && !activeDocumentIsMultiServer', unavailableHint: 'Open a single-target query and enable Query Hints in Options.',
    menus: [{ menu: 'editor.queryHints', group: '3_options', order: 7, title: 'Configure This Hint…', mnemonic: 'c' }]
  },
  // Edit › Advanced › Word Wrap, where SSMS has it.
  'editor.toggleWordWrap': {
    title: 'Toggle Word Wrap', category: 'View', icon: 'word-wrap', toggled: 'editorWordWrap', providers: both,
    // ⌥Z types Ω on macOS.
    keybindings: [{ win: 'alt+z', linux: 'alt+z' }], menus: [{ menu: 'edit.advanced', group: '2_view', order: 2, title: 'Word Wrap', mnemonic: 'w' }]
  },
  // Visual Studio's Insert key: overtype replaces the character after the caret. macOS keyboards have no Insert key.
  'editor.toggleOvertype': {
    title: 'Toggle Insert/Overtype Mode', category: 'Edit', keywords: ['insert', 'overtype', 'overwrite', 'ins', 'ovr'], toggled: 'editorOvertype', providers: both,
    precondition: 'activeDocumentIsText', unavailableHint: openFirst, keybindings: [{ win: 'insert', linux: 'insert', when: 'editorTextFocus' }]
  },
  'edit.find': {
    title: 'Find', category: 'Edit', icon: 'search', keywords: ['quick'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+f', native: true }], menus: [{ menu: 'edit.findReplace', group: '1_find', order: 1, title: 'Quick Find', mnemonic: 'q' }]
  },
  'edit.replace': {
    title: 'Replace', category: 'Edit', icon: 'replace', keywords: ['quick'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'ctrl+h', linux: 'ctrl+h', mac: 'alt+mod+f', native: true }], menus: [{ menu: 'edit.findReplace', group: '1_find', order: 2, title: 'Quick Replace', mnemonic: 'r' }]
  },
  'edit.toggleLineComment': {
    title: 'Toggle Line Comment', category: 'Edit', icon: 'comment', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+/', native: true }], menus: [{ menu: 'edit.advanced', group: '3_comment', order: 3, mnemonic: 't' }]
  },
  'edit.commentLines': {
    title: 'Comment Selection', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+k mod+c', native: true }], menus: [{ menu: 'edit.advanced', group: '3_comment', order: 1, mnemonic: 'm' }]
  },
  'edit.uncommentLines': {
    title: 'Uncomment Selection', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+k mod+u', native: true }], menus: [{ menu: 'edit.advanced', group: '3_comment', order: 2, mnemonic: 'n' }]
  },
  // Monaco line operations and multi-cursor / occurrence-replacement actions (F1 palette + Edit › Advanced).
  // Keys colliding with SSMS/Varia (Ctrl+Enter, Ctrl+Shift+Enter, Ctrl+Shift+L, Ctrl+K Ctrl+X, Ctrl+K Ctrl+L, Ctrl+[) stay with Varia;
  // catalogued colliding actions remain runnable from F1 and remappable in Options › Shortcuts.
  'edit.moveLinesUp': {
    title: 'Move Line Up', category: 'Edit', keywords: ['line', 'move', 'swap', 'reorder', 'up'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'alt+up', native: true }], menus: [{ menu: 'edit.advanced', group: '6_lines', order: 1, mnemonic: 'o' }]
  },
  'edit.moveLinesDown': {
    title: 'Move Line Down', category: 'Edit', keywords: ['line', 'move', 'swap', 'reorder', 'down'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'alt+down', native: true }], menus: [{ menu: 'edit.advanced', group: '6_lines', order: 2, mnemonic: 'v' }]
  },
  'edit.copyLinesUp': {
    title: 'Copy Line Up', category: 'Edit', keywords: ['line', 'copy', 'duplicate', 'up'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'shift+alt+up', linux: 'ctrl+shift+alt+up', mac: 'shift+alt+up', native: true }], menus: [{ menu: 'edit.advanced', group: '6_lines', order: 3, mnemonic: 'c' }]
  },
  'edit.copyLinesDown': {
    title: 'Copy Line Down', category: 'Edit', keywords: ['line', 'copy', 'duplicate', 'down'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'shift+alt+down', linux: 'ctrl+shift+alt+down', mac: 'shift+alt+down', native: true }], menus: [{ menu: 'edit.advanced', group: '6_lines', order: 4, mnemonic: 'p' }]
  },
  'edit.deleteLines': {
    title: 'Delete Line', category: 'Edit', keywords: ['line', 'delete', 'remove', 'kill'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+shift+k', native: true }]
  },
  'edit.duplicateSelection': {
    title: 'Duplicate Selection', category: 'Edit', keywords: ['duplicate', 'copy', 'clone', 'line', 'selection'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both
  },
  'edit.insertLineAbove': {
    title: 'Insert Line Above', category: 'Edit', keywords: ['line', 'insert', 'new', 'above', 'before'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both
  },
  'edit.insertLineBelow': {
    title: 'Insert Line Below', category: 'Edit', keywords: ['line', 'insert', 'new', 'below', 'after'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both
  },
  'edit.joinLines': {
    title: 'Join Lines', category: 'Edit', keywords: ['line', 'join', 'merge', 'concat'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ mac: 'ctrl+j', native: true }]
  },
  'edit.sortLinesAscending': {
    title: 'Sort Lines Ascending', category: 'Edit', keywords: ['sort', 'lines', 'ascending', 'order', 'az'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both
  },
  'edit.sortLinesDescending': {
    title: 'Sort Lines Descending', category: 'Edit', keywords: ['sort', 'lines', 'descending', 'order', 'za'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both
  },
  'edit.removeDuplicateLines': {
    title: 'Delete Duplicate Lines', category: 'Edit', keywords: ['duplicate', 'unique', 'dedupe', 'remove', 'lines'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both
  },
  'edit.trimTrailingWhitespace': {
    title: 'Trim Trailing Whitespace', category: 'Edit', keywords: ['trim', 'whitespace', 'trailing', 'spaces', 'clean'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both
  },
  'edit.addSelectionToNextMatch': {
    title: 'Add Selection To Next Find Match', category: 'Edit', keywords: ['selection', 'match', 'occurrence', 'multicursor', 'replace', 'next', 'find'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+d', native: true }], menus: [{ menu: 'edit.advanced', group: '7_selection', order: 1, mnemonic: 'a' }]
  },
  'edit.moveSelectionToNextMatch': {
    title: 'Move Last Selection To Next Find Match', category: 'Edit', keywords: ['selection', 'match', 'skip', 'multicursor', 'next'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+k mod+d', native: true }]
  },
  'edit.changeAllOccurrences': {
    title: 'Change All Occurrences', category: 'Edit', keywords: ['selection', 'match', 'replace', 'rename', 'all', 'occurrences', 'multicursor'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+f2', native: true }], menus: [{ menu: 'edit.advanced', group: '7_selection', order: 2 }]
  },
  'edit.addCursorAbove': {
    title: 'Add Cursor Above', category: 'Edit', keywords: ['cursor', 'caret', 'multicursor', 'above', 'up'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'ctrl+alt+up', linux: 'shift+alt+up', mac: 'alt+mod+up', native: true }]
  },
  'edit.addCursorBelow': {
    title: 'Add Cursor Below', category: 'Edit', keywords: ['cursor', 'caret', 'multicursor', 'below', 'down'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'ctrl+alt+down', linux: 'shift+alt+down', mac: 'alt+mod+down', native: true }]
  },
  'edit.addCursorsToLineEnds': {
    title: 'Add Cursors to Line Ends', category: 'Edit', keywords: ['cursor', 'caret', 'multicursor', 'line', 'ends'], precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'shift+alt+i', native: true }]
  },
  // SSMS's editing commands: Find and Replace, Go To Line, Edit › Advanced, Bookmarks, and IntelliSense's snippets.
  'edit.findNext': {
    title: 'Find Next', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'f3', linux: 'f3', mac: 'mod+g', native: true }, { mac: 'f3', native: true }], menus: [{ menu: 'edit.findReplace', group: '2_next', order: 1, mnemonic: 'n' }]
  },
  'edit.findPrevious': {
    title: 'Find Previous', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'shift+f3', linux: 'shift+f3', mac: 'mod+shift+g', native: true }, { mac: 'shift+f3', native: true }],
    menus: [{ menu: 'edit.findReplace', group: '2_next', order: 2, mnemonic: 'p' }]
  },
  // SSMS's Ctrl+G; ⌘G is Find Next on macOS, so macOS uses ⌃G, as VS Code does.
  'edit.goToLine': {
    title: 'Go To Line…', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'ctrl+g', linux: 'ctrl+g', mac: 'ctrl+g', when: 'editorFocus' }], menus: [{ menu: 'edit', group: '3_find', order: 2, mnemonic: 'g' }]
  },
  'edit.makeUppercase': {
    title: 'Make Uppercase', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+shift+u', when: 'editorTextFocus' }], menus: [{ menu: 'edit.advanced', group: '1_case', order: 1, mnemonic: 'u' }]
  },
  'edit.makeLowercase': {
    title: 'Make Lowercase', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+shift+l', when: 'editorTextFocus' }], menus: [{ menu: 'edit.advanced', group: '1_case', order: 2, mnemonic: 'l' }]
  },
  // No keys: Tab and Shift+Tab indent selected lines, and SSMS has none for these.
  'edit.increaseIndent': {
    title: 'Increase Line Indent', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    menus: [{ menu: 'edit.advanced', group: '4_indent', order: 1, mnemonic: 'i' }]
  },
  'edit.decreaseIndent': {
    title: 'Decrease Line Indent', category: 'Edit', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    menus: [{ menu: 'edit.advanced', group: '4_indent', order: 2, mnemonic: 'd' }]
  },
  // No key: SSMS's Ctrl+R Ctrl+W cannot coexist with Ctrl+R alone toggling the results pane.
  'editor.toggleWhitespace': {
    title: 'View White Space', category: 'View', icon: 'whitespace', toggled: 'editorWhitespace', providers: both,
    menus: [{ menu: 'edit.advanced', group: '2_view', order: 1, mnemonic: 'h' }]
  },
  'editor.toggleLineNumbers': { title: 'Toggle Line Numbers', category: 'View', toggled: 'editorLineNumbers', providers: both },
  'edit.toggleBookmark': {
    title: 'Toggle Bookmark', category: 'Edit', icon: 'bookmark', precondition: 'activeDocumentIsText', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+k mod+k', native: true, bridge: true }], menus: [{ menu: 'edit.bookmarks', group: '1_toggle', order: 1, mnemonic: 't' }]
  },
  'edit.previousBookmark': {
    title: 'Previous Bookmark', category: 'Edit', icon: 'bookmark', precondition: 'hasBookmarks', unavailableHint: noBookmarks, providers: both,
    keybindings: [{ key: 'mod+k mod+p', native: true, bridge: true }], menus: [{ menu: 'edit.bookmarks', group: '2_navigate', order: 1, mnemonic: 'p' }]
  },
  'edit.nextBookmark': {
    title: 'Next Bookmark', category: 'Edit', icon: 'bookmark', precondition: 'hasBookmarks', unavailableHint: noBookmarks, providers: both,
    keybindings: [{ key: 'mod+k mod+n', native: true, bridge: true }], menus: [{ menu: 'edit.bookmarks', group: '2_navigate', order: 2, mnemonic: 'n' }]
  },
  'edit.clearBookmarks': {
    title: 'Clear Bookmarks', category: 'Edit', icon: 'bookmark', precondition: 'hasBookmarks', unavailableHint: noBookmarks, providers: both,
    keybindings: [{ key: 'mod+k mod+l', native: true, bridge: true }], menus: [{ menu: 'edit.bookmarks', group: '3_clear', order: 1, mnemonic: 'c' }]
  },
  'edit.previousBookmarkInDocument': {
    title: 'Previous Bookmark In Document', category: 'Edit', icon: 'bookmark', precondition: 'activeDocumentHasBookmarks', unavailableHint: noDocumentBookmarks, providers: both,
    menus: [{ menu: 'edit.bookmarks', group: '4_document', order: 1, mnemonic: 'r' }]
  },
  'edit.nextBookmarkInDocument': {
    title: 'Next Bookmark In Document', category: 'Edit', icon: 'bookmark', precondition: 'activeDocumentHasBookmarks', unavailableHint: noDocumentBookmarks, providers: both,
    menus: [{ menu: 'edit.bookmarks', group: '4_document', order: 2, mnemonic: 'x' }]
  },
  'edit.quickFix': {
    title: 'Quick Fix…', category: 'Edit', keywords: ['expand', 'star', 'qualify', 'alias', 'as', 'format', 'statement', 'codeaction', 'refactor', 'lightbulb'],
    precondition: 'activeDocumentIsQuery && !documentBusy && !activeDocumentCrossFile', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+.', when: 'editorFocus', native: true }],
    menus: [{ menu: 'edit.intellisense', group: '1_snippets', order: 3, mnemonic: 'q' }, { menu: 'editor.context', group: '0_snippets', order: 3, mnemonic: 'q' }]
  },
  'edit.insertSnippet': {
    title: 'Insert Snippet…', category: 'Edit', icon: 'symbol-snippet', keywords: ['template', 'create'], precondition: 'activeDocumentIsQuery && !documentBusy && !activeDocumentCrossFile', unavailableHint: openFirst,
    keybindings: [{ key: 'mod+k mod+x', native: true, bridge: true }],
    menus: [{ menu: 'edit.intellisense', group: '1_snippets', order: 1, mnemonic: 'i' }, { menu: 'editor.context', group: '0_snippets', order: 1, mnemonic: 'i' }]
  },
  'edit.surroundWith': {
    title: 'Surround With…', category: 'Edit', icon: 'symbol-snippet', keywords: ['begin', 'if', 'while', 'snippet'], precondition: 'activeDocumentIsQuery && !documentBusy && !activeDocumentCrossFile', unavailableHint: openFirst,
    keybindings: [{ key: 'mod+k mod+s', native: true, bridge: true }],
    menus: [{ menu: 'edit.intellisense', group: '1_snippets', order: 2, mnemonic: 's' }, { menu: 'editor.context', group: '0_snippets', order: 2, mnemonic: 's' }]
  },
  'edit.refreshIntelliSense': {
    title: 'Refresh Local Cache', category: 'Edit', icon: 'refresh', keywords: ['intellisense', 'schema', 'metadata', 'cache'],
    precondition: 'backendReady && !documentBusy', unavailableHint: 'Connect a SQL query to refresh its IntelliSense cache.', providers: both,
    keybindings: [{ key: 'mod+shift+r', when: 'editorFocus && !inputFocus' }],
    menus: [{ menu: 'edit.intellisense', group: '2_cache', order: 1, mnemonic: 'r' }]
  },
  // SSMS's F12 scripts the object under the caret (CREATE) to a new query; Alt+F12 opens Peek's card at the caret, as SSMS's
  // inline Peek Definition does. Peek's own read-only editor takes both through its own focus key (peekEditorFocus), so
  // neither needs a query-tab key there. With the pointer, Ctrl+hover (gestures.ts editor.peekHover) opens the card as Object
  // Explorer's does, and Ctrl+click (editor.goToDefinition) opens a Peek tab (edit.openPeekTab). In a BigQuery tab F12 opens a
  // view's or routine's free definition instead, and Peek opens on its Definition tab (EditorPeekService).
  'edit.goToDefinition': {
    title: 'Go To Definition', category: 'Edit', icon: 'go-to-file', keywords: ['goto', 'script', 'create', 'navigate', 'object'],
    precondition: 'backendReady', unavailableHint: definitionHint, providers: both,
    keybindings: [{ key: 'f12', when: 'editorTextFocus || peekEditorFocus' }],
    menus: [{ menu: 'editor.context', group: '2_definition', order: 1, mnemonic: 'g' }]
  },
  'edit.peekDefinition': {
    title: 'Peek Definition', category: 'Edit', icon: 'eye', keywords: ['peek', 'properties', 'preview', 'object'],
    precondition: 'backendReady', unavailableHint: definitionHint, providers: both,
    keybindings: [{ key: 'alt+f12', when: 'editorTextFocus || peekEditorFocus' }],
    menus: [{ menu: 'editor.context', group: '2_definition', order: 2, mnemonic: 'k' }]
  },
  'edit.openPeekTab': {
    title: 'Open Definition in Peek Tab', category: 'Edit', icon: 'link-external', keywords: ['peek', 'properties', 'preview', 'object', 'document', 'tab'],
    precondition: 'backendReady', unavailableHint: definitionHint, providers: both,
    menus: [{ menu: 'editor.context', group: '2_definition', order: 3, mnemonic: 'f' }]
  },
  // Text commands that read the query's tokens, so strings, comments and variables never change
  // (src/renderer/src/editor/sql-transforms.ts): Toggle Brackets is SQL Server's, the comma commands read GoogleSQL too. Ctrl+[
  // overrides Monaco's outdentLines action in the query editor; Tab, Shift+Tab, and Edit › Advanced handle indentation.
  'edit.toggleBrackets': {
    title: 'Toggle Brackets', category: 'Edit', keywords: ['brackets', 'quote', 'quotename', 'identifiers', 'names', 'delimit', 'square'],
    precondition: 'activeDocumentIsQuery && !activeDocumentCrossFile', unavailableHint: 'Open a SQL Server query first.',
    keybindings: [{ key: 'mod+[', when: 'editorTextFocus' }],
    menus: [{ menu: 'edit.advanced', group: '5_sql', order: 1, mnemonic: 'b' }, { menu: 'editor.context', group: '3_format', order: 1, mnemonic: 'b' }]
  },
  'edit.commasToFront': {
    title: 'Move Commas to Front', category: 'Edit', keywords: ['commas', 'leading', 'select', 'list', 'format', 'style'],
    precondition: 'activeDocumentIsQuery && !activeDocumentCrossFile', unavailableHint: openFirst, providers: both,
    menus: [{ menu: 'edit.advanced', group: '5_sql', order: 2, mnemonic: 'f' }, { menu: 'editor.context', group: '3_format', order: 2, mnemonic: 'm' }]
  },
  'edit.commasToEnd': {
    title: 'Move Commas to End', category: 'Edit', keywords: ['commas', 'trailing', 'select', 'list', 'format', 'style'],
    precondition: 'activeDocumentIsQuery && !activeDocumentCrossFile', unavailableHint: openFirst, providers: both,
    menus: [{ menu: 'edit.advanced', group: '5_sql', order: 3, mnemonic: 'e' }, { menu: 'editor.context', group: '3_format', order: 3, mnemonic: 'v' }]
  },
  // Unified SQL Formatter commands (QOL-07d): platform-safe bindings passing reservedReason() on all 3 platforms.
  // Format Document uses Ctrl+Shift+F on macOS because ⇧⌥F types Ï on macOS keyboards.
  'edit.formatDocument': {
    title: 'Format Document', category: 'Edit', icon: 'list-flat', keywords: ['format', 'beautify', 'pretty', 'indent', 'sql', 'profile'],
    precondition: 'activeDocumentIsQuery && !documentBusy && !activeDocumentCrossFile', unavailableHint: openFirst, providers: both,
    keybindings: [{ win: 'alt+shift+f', linux: 'alt+shift+f', mac: 'ctrl+shift+f', when: 'editorTextFocus' }],
    menus: [{ menu: 'edit.advanced', group: '5_sql', order: 4, mnemonic: 'r' }, { menu: 'editor.context', group: '3_format', order: 4 }]
  },
  'edit.formatSelection': {
    title: 'Format Selection', category: 'Edit', keywords: ['format', 'selection', 'range', 'sql'],
    precondition: 'activeDocumentIsQuery && !documentBusy && !activeDocumentCrossFile', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+k mod+f', native: true, bridge: true }],
    menus: [{ menu: 'edit.advanced', group: '5_sql', order: 5, mnemonic: 's' }]
  },
  'edit.formatStatementAtCaret': {
    title: 'Format Statement at Caret', category: 'Edit', keywords: ['format', 'statement', 'caret', 'current', 'sql'],
    precondition: 'activeDocumentIsQuery && !documentBusy && !activeDocumentCrossFile', unavailableHint: openFirst, providers: both,
    menus: [{ menu: 'edit.advanced', group: '5_sql', order: 6 }]
  },
  'edit.formatWithProfile': {
    title: 'Format With Profile…', category: 'Edit', icon: 'settings-gear', keywords: ['format', 'profile', 'picker', 'river', 'compact', 'style', 'sql'],
    precondition: 'activeDocumentIsQuery && !documentBusy && !activeDocumentCrossFile', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'mod+k f', native: true, bridge: true }],
    menus: [{ menu: 'edit.advanced', group: '5_sql', order: 7 }, { menu: 'editor.context', group: '3_format', order: 5, mnemonic: 'w' }]
  },
  'edit.nextSqlIssue': {
    title: 'Next SQL Issue', category: 'Edit', keywords: ['error', 'warning', 'diagnostic', 'squiggle'], precondition: 'activeDocumentIsQuery', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'alt+f8', native: true }], menus: [{ menu: 'edit.intellisense', group: '3_issues', order: 1, mnemonic: 'n' }]
  },
  'edit.previousSqlIssue': {
    title: 'Previous SQL Issue', category: 'Edit', keywords: ['error', 'warning', 'diagnostic', 'squiggle'], precondition: 'activeDocumentIsQuery', unavailableHint: openFirst, providers: both,
    keybindings: [{ key: 'alt+shift+f8', native: true }], menus: [{ menu: 'edit.intellisense', group: '3_issues', order: 2, mnemonic: 'p' }]
  },
  // SSMS's Activity Monitor (docs/activity-monitor.md): one per connection, opened from a server's menu, View or the
  // palette. SSMS's Ctrl+Alt+A is AltGr on Windows and Linux layouts (reservedReason), so only macOS has its key, ⌥⌘A.
  'activity.open': {
    title: 'Activity Monitor', category: 'Tools', icon: 'pulse', keywords: ['activity', 'monitor', 'processes', 'sessions', 'blocking', 'waits', 'performance'],
    precondition: 'backendReady && !documentBusy', unavailableHint: 'Wait for the backend to start and for the open document task to finish.', keybindings: [{ mac: 'alt+mod+a' }],
    menus: [
      // 'm', not 'a': View › Search already has 'a' (tests/command-catalog.test.ts).
      { menu: 'view', group: '2_monitor', order: 1, mnemonic: 'm' },
      { menu: 'explorer.context', group: '1_query', order: 5, mnemonic: 't', when: "explorerNode == 'server' && !explorerServerLost && !explorerMultiSelected" }
    ]
  },
  'queryStore.open': {
    title: 'Query Store', category: 'Tools', icon: 'graph', keywords: ['querystore', 'regressed', 'forced', 'resource', 'tracked', 'performance', 'plans'],
    methods: ['queryStore.query'],
    precondition: 'backendReady && !documentBusy', unavailableHint: 'Connect to a SQL Server 2016+ or Azure SQL database first.',
    menus: [
      { menu: 'explorer.context', group: '1_query', order: 6, title: 'Open Query Store', mnemonic: 'o', when: "(explorerNode == 'queryStoreView' || (explorerNode == 'folder' && explorerFolder == 'queryStore')) && !explorerServerLost && !explorerMultiSelected" }
    ]
  },
  // The monitor's header verbs and keys act on the active monitor. Pause stops collecting (no SQL), as SSMS's does.
  'activity.togglePause': {
    title: 'Pause', category: 'Activity Monitor', icon: 'debug-pause', keywords: ['resume', 'stop', 'live'], toggled: 'activityPaused',
    precondition: 'activeDocumentIsActivityMonitor', unavailableHint: 'Open the Activity Monitor first (Tools: Activity Monitor), and reconnect it if it has stopped.'
  },
  'activity.refresh': {
    title: 'Refresh Now', category: 'Activity Monitor', icon: 'refresh', keywords: ['sample', 'update'], precondition: 'activeDocumentIsActivityMonitor && !activityPaused',
    unavailableHint: 'Open the Activity Monitor first, and resume or reconnect it if it is paused or stopped.', keybindings: [{ key: 'f5', when: 'activityMonitorFocus' }]
  },
  'activity.setInterval': {
    title: 'Set Refresh Interval…', category: 'Activity Monitor', icon: 'watch', keywords: ['interval', 'seconds', 'sample'], precondition: 'activeDocumentIsActivityMonitor', unavailableHint: openMonitor
  },
  'activity.setChartWindow': {
    title: 'Set Chart Window…', category: 'Activity Monitor', icon: 'graph-line', keywords: ['chart', 'history', 'minutes', 'window'], precondition: 'activeDocumentIsActivityMonitor', unavailableHint: openMonitor
  },
  'activity.toggleSplit': {
    title: 'Split View', category: 'Activity Monitor', icon: 'split-horizontal', keywords: ['pane', 'split', 'two'], toggled: 'activitySplit',
    precondition: 'activeDocumentIsActivityMonitor', unavailableHint: openMonitor
  },
  // SSMS's F6 and Shift+F6: the tiles, the charts and each pane in turn.
  'activity.nextPane': {
    title: 'Next Panel', category: 'Activity Monitor', palette: false, precondition: 'activeDocumentIsActivityMonitor', unavailableHint: openMonitor,
    keybindings: [{ key: 'f6', when: 'activityMonitorFocus' }]
  },
  'activity.previousPane': {
    title: 'Previous Panel', category: 'Activity Monitor', palette: false, precondition: 'activeDocumentIsActivityMonitor', unavailableHint: openMonitor,
    keybindings: [{ key: 'shift+f6', when: 'activityMonitorFocus' }]
  },
  // SSMS's Details and Kill Process on a session's row (Sessions, Blocking, Active Expensive Queries): the row Query Output's
  // menu was opened on, else the focused grid's active row, else the active row of the session pane last focused. SSMS
  // binds no key to either (Alt+Enter stays reserved for the editor on Windows and Linux; SSIS Studio binds it only outside editor and text focus); Kill Process always asks first.
  'activity.sessionDetails': {
    title: 'Session Details…', category: 'Activity Monitor', icon: 'info', keywords: ['details', 'session', 'process', 'spid', 'inputbuffer', 'statement', 'locks'], methods: ['activity.details'],
    precondition: 'activeDocumentIsActivityMonitor', unavailableHint: 'Select a session in Sessions, Blocking or Active Expensive Queries first.',
    menus: [{ menu: 'output.context', group: '0_session', order: 1, title: 'Details…', mnemonic: 'l', when: "outputView == 'live' && outputLiveRows == 'session'" }]
  },
  'activity.killProcess': {
    title: 'Kill Process…', category: 'Activity Monitor', icon: 'circle-slash', keywords: ['kill', 'end', 'terminate', 'session', 'process', 'spid', 'rollback'], methods: ['activity.kill'],
    precondition: 'activeDocumentIsActivityMonitor', unavailableHint: 'Select a session you may end in Sessions, Blocking or Active Expensive Queries first.',
    menus: [{ menu: 'output.context', group: '0_session', order: 2, mnemonic: 'k', when: "outputView == 'live' && outputLiveRows == 'session'" }]
  },
  // AG-16: a session that runs a SQL Server Agent job step (its Agent Job link). Open Job opens the job's document at its History,
  // focused if open; Stop Job is AG-2's guarded stopJob on the job the session's program name names, as the job's menu has it.
  'activity.openJob': {
    title: 'Open Job', category: 'Activity Monitor', icon: 'go-to-file', keywords: ['agent', 'job', 'step', 'history', 'sqlagent'],
    precondition: 'activeDocumentIsActivityMonitor', unavailableHint: 'Select a session that runs a SQL Server Agent job step first.',
    menus: [{ menu: 'output.context', group: '0_session', order: 3, mnemonic: 'j', when: "outputView == 'live' && outputLiveRows == 'session'" }]
  },
  'activity.stopJob': {
    title: 'Stop Job', category: 'Activity Monitor', icon: 'debug-stop', keywords: ['agent', 'job', 'stop', 'cancel', 'sqlagent'], methods: ['actions.execute'],
    precondition: 'activeDocumentIsActivityMonitor', unavailableHint: 'Select a session that runs a SQL Server Agent job step first.',
    menus: [{ menu: 'output.context', group: '0_session', order: 4, mnemonic: 'p', when: "outputView == 'live' && outputLiveRows == 'session'" }]
  },
  // Direct execution plan peek (QOL-16): live query statistics XML or cached plan XML for the selected session/request.
  'activity.viewLivePlan': {
    title: 'View Live Plan', category: 'Activity Monitor', icon: 'execution-plan', keywords: ['live', 'plan', 'execution', 'query', 'statistics', 'showplan', 'session'], methods: ['activity.sessionPlan'],
    precondition: 'activeDocumentIsActivityMonitor', unavailableHint: 'Select a session in Sessions, Blocking or Active Expensive Queries first.',
    menus: [{ menu: 'output.context', group: '0_session', order: 5, when: "outputView == 'live' && outputLiveRows == 'session'" }]
  },
  'activity.viewCachedPlan': {
    title: 'View Cached Plan', category: 'Activity Monitor', icon: 'file-code', keywords: ['cached', 'plan', 'execution', 'query', 'showplan', 'session'], methods: ['activity.sessionPlan'],
    precondition: 'activeDocumentIsActivityMonitor', unavailableHint: 'Select a session in Sessions, Blocking or Active Expensive Queries first.',
    menus: [{ menu: 'output.context', group: '0_session', order: 6, when: "outputView == 'live' && outputLiveRows == 'session'" }]
  },
  // SSMS's Shift+Esc.
  'activity.close': {
    title: 'Close Activity Monitor', category: 'Activity Monitor', icon: 'close', precondition: 'activeDocumentIsActivityMonitor && !documentBusy', unavailableHint: openMonitor,
    keybindings: [{ key: 'shift+escape', when: 'activityMonitorFocus' }]
  },
  // Deadlock Graph Viewer (QOL-17): live system_health deadlocks and .xdl file viewing on the Pixi canvas.
  'deadlocks.recent': {
    title: 'View Recent Deadlocks…', category: 'Tools', icon: 'deadlock',
    keywords: ['deadlock', 'graph', 'systemhealth', 'xdl', 'xml', 'locks', 'victim', 'activity', 'events'],
    methods: ['deadlocks.list', 'deadlocks.get'],
    precondition: 'backendReady && !documentBusy',
    unavailableHint: 'Wait for the backend to start and for the open document task to finish.',
    menus: [
      { menu: 'view', group: '2_monitor', order: 2, mnemonic: 'k' },
      { menu: 'explorer.context', group: '1_query', order: 13, mnemonic: 'l', when: "explorerNode == 'server' && !explorerServerLost && !explorerMultiSelected" }
    ]
  },
  'deadlocks.openFile': {
    title: 'Open Deadlock Graph…', category: 'File', icon: 'deadlock',
    keywords: ['deadlock', 'xdl', 'graph', 'open', 'xml', 'victim'],
    precondition: '!documentBusy',
    unavailableHint: 'Wait for the open document task to finish.',
    providers: both
  },
  // Not theme.*: PR1's theme menu items (theme.mode.*, theme.create, …) come from themeMenuModel and keep those ids.
  'preferences.colorTheme': {
    title: 'Color Theme…', category: 'Preferences', icon: 'symbol-color', keywords: ['dark', 'light', 'appearance'], providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'theme', group: '0_pick', order: 1, mnemonic: 'c' }]
  },
  'preferences.createTheme': { title: 'Create Custom Theme…', category: 'Preferences', icon: 'new-file', keywords: ['color'], providers: both, workspaces: bothWorkspaces },
  'preferences.openThemesFolder': { title: 'Open Themes Folder', category: 'Preferences', icon: 'folder-opened', keywords: ['color'], providers: both, workspaces: bothWorkspaces },
  'preferences.reloadThemes': { title: 'Reload Themes', category: 'Preferences', icon: 'refresh', keywords: ['color'], providers: both, workspaces: bothWorkspaces },
  // View › Theme's theme and mode items in custom menus: the choice travels as the item's arguments.
  'preferences.setTheme': { title: 'Set Color Theme', category: 'Preferences', palette: false, providers: both, workspaces: bothWorkspaces },
  // SSMS's Tools › Options; ⌘, is the macOS settings key.
  'preferences.options': {
    title: 'Options…', category: 'Preferences', icon: 'settings-gear', keywords: ['settings', 'scripting', 'ssms', 'preferences', 'timeout', 'font', 'tab', 'wrap'], providers: both, workspaces: bothWorkspaces,
    keybindings: [{ mac: 'mod+,' }], menus: [{ menu: 'tools', group: '1_options', order: 1, mnemonic: 'o' }]
  },
  // The Options dialog's search box, as Visual Studio's Ctrl+E; the dialog is modal, so its key is too.
  'options.focusSearch': {
    title: 'Search Options', category: 'Preferences', palette: false, allowInModal: true, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+e', when: 'optionsDialogFocus', modal: true }]
  },
  // Ctrl+Shift+= too: Electron's own Zoom In key (Ctrl++, ⌘+), which the menus used before they showed Ctrl+=.
  'view.zoomIn': {
    title: 'Zoom In', category: 'View', icon: 'zoom-in', role: 'zoomIn', keybindings: [{ key: 'mod+=', native: true }, { key: 'mod+shift+=', native: true }], providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'view', group: '4_zoom', order: 1, mnemonic: 'i' }]
  },
  'view.zoomOut': {
    title: 'Zoom Out', category: 'View', icon: 'zoom-out', role: 'zoomOut', keybindings: [{ key: 'mod+-', native: true }], menus: [{ menu: 'view', group: '4_zoom', order: 2, mnemonic: 'o' }], providers: both, workspaces: bothWorkspaces
  },
  'view.resetZoom': {
    title: 'Reset Zoom', category: 'View', role: 'resetZoom', keybindings: [{ key: 'mod+0', native: true }], menus: [{ menu: 'view', group: '4_zoom', order: 3, mnemonic: 'z' }], providers: both, workspaces: bothWorkspaces
  },
  'view.toggleFullScreen': {
    title: 'Toggle Full Screen', category: 'View', icon: 'screen-full', role: 'togglefullscreen', keybindings: [{ win: 'f11', linux: 'f11', mac: 'ctrl+meta+f', native: true }], providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'view', group: '4_zoom', order: 4, title: 'Full Screen', mnemonic: 'f' }]
  },
  // Toasts never take focus by themselves: this moves it to the newest, where Tab reaches its buttons and Escape dismisses it.
  'notifications.focus': {
    title: 'Focus Notifications', category: 'View', icon: 'bell', keywords: ['toast', 'notification', 'message'], precondition: 'hasNotifications', providers: both, workspaces: bothWorkspaces,
    unavailableHint: 'There are no notifications.'
  },
  'notifications.clearAll': {
    title: 'Clear All Notifications', category: 'View', icon: 'clear-all', keywords: ['toast', 'notification', 'dismiss'], precondition: 'hasNotifications', providers: both, workspaces: bothWorkspaces,
    unavailableHint: 'There are no notifications.'
  },
  // No key: Ctrl+R and ⌘R toggle the results pane, as in SSMS.
  'developer.reloadWindow': { title: 'Reload Window', category: 'Developer', menus: [{ menu: 'view', group: 'z_developer', order: 1, mnemonic: 'e' }], providers: both, workspaces: bothWorkspaces },
  'developer.toggleDevTools': {
    title: 'Toggle Developer Tools', category: 'Developer', icon: 'tools', role: 'toggleDevTools', keybindings: [{ win: 'ctrl+shift+i', linux: 'ctrl+shift+i', mac: 'alt+meta+i', native: true }], providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'view', group: 'z_developer', order: 2, mnemonic: 'd' }]
  },
  'help.gettingStarted': {
    title: 'Getting Started', category: 'Help', icon: 'info', keywords: ['guide', 'learn', 'tutorial', 'help', 'start'], providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'help', group: '0_guides', order: 1, mnemonic: 'g' }]
  },
  'help.openGuide': { title: 'Open Getting Started Guide', category: 'Help', palette: false, providers: both, workspaces: bothWorkspaces },
  'help.about': {
    title: 'About Varia', category: 'Help', icon: 'info', keywords: ['version', 'build', 'support', 'product'], providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'help', group: 'z_about', order: 1, mnemonic: 'a' }]
  },
  'help.openProject': { title: 'Varia on GitHub', category: 'Help', icon: 'link-external', keywords: ['project', 'repository', 'source', 'support'], providers: both, workspaces: bothWorkspaces },
  'help.viewLicense': { title: 'View License', category: 'Help', icon: 'link-external', keywords: ['licence', 'mit', 'copyright', 'legal'], providers: both, workspaces: bothWorkspaces },
  'help.viewThirdPartyNotices': { title: 'View Third-Party Notices', category: 'Help', icon: 'link-external', keywords: ['licence', 'attribution', 'credits', 'legal'], providers: both, workspaces: bothWorkspaces },
  'help.reportIssue': { title: 'Report an Issue', category: 'Help', icon: 'link-external', keywords: ['bug', 'support', 'problem', 'feedback'], providers: both, workspaces: bothWorkspaces },
  // SSMS 22's Help › Clear Entra ID Token Cache: main asks first, then the backend forgets every Microsoft Entra token.
  'help.clearEntraTokenCache': {
    providerContext: 'own',
    title: 'Clear Entra ID Token Cache', category: 'Help', icon: 'discard', keywords: ['entra', 'azure', 'token', 'signin', 'login', 'mfa'], methods: ['entra.cache.clear'], workspaces: bothWorkspaces,
    menus: [{ menu: 'help', group: '1_entra', order: 1, mnemonic: 'e' }]
  },
  // Varia's own updates (src/shared/updates.ts): main checks GitHub's releases, downloads and verifies, then installs once
  // the app has closed. SSMS 22's Check for Updates opens the Visual Studio Installer instead.
  'help.checkForUpdates': {
    title: 'Check for Updates', category: 'Help', icon: 'sync', keywords: ['update', 'upgrade', 'version', 'release', 'latest'], precondition: '!updateBusy', providers: both, workspaces: bothWorkspaces,
    unavailableHint: 'An update check or download is already running.', menus: [{ menu: 'help', group: '2_updates', order: 1, mnemonic: 'u' }]
  },
  'help.downloadUpdate': {
    title: 'Download Update', category: 'Help', icon: 'cloud-download', keywords: ['update', 'upgrade', 'download'], precondition: 'updateAvailable', providers: both, workspaces: bothWorkspaces,
    unavailableHint: 'No update is waiting to download. Check for updates first.'
  },
  'help.restartToUpdate': {
    title: 'Restart to Update', category: 'Help', icon: 'debug-restart', keywords: ['update', 'upgrade', 'install', 'restart'], precondition: 'updateReady', providers: both, workspaces: bothWorkspaces,
    unavailableHint: 'No update has been downloaded yet.', menus: [{ menu: 'help', group: '2_updates', order: 2, mnemonic: 'r' }]
  },
  'help.releaseNotes': {
    title: 'Release Notes', category: 'Help', icon: 'link-external', keywords: ['update', 'changelog', 'news', 'release', 'download', 'github'], providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'help', group: '2_updates', order: 3, mnemonic: 'n' }]
  },
  'help.openDownloads': { title: 'Open Release Downloads', category: 'Help', icon: 'link-external', keywords: ['update', 'download', 'installer', 'manual'], providers: both, workspaces: bothWorkspaces },
  'help.copyDiagnostics': {
    title: 'Copy Diagnostics', category: 'Help', icon: 'copy',
    keywords: ['diagnostics', 'debug', 'crash', 'support', 'bug', 'report', 'stderr'],
    providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'help', group: '3_diagnostics', order: 1, mnemonic: 'd' }]
  },
  // The Query Output menu and the results grid's keys: the grid copies its selected cells, and Messages their selected
  // text (Ctrl+C there is Chromium's copy). Select All selects the grid's cells, or only the text of Messages.
  // A live view's grid (an Activity Monitor pane, or SSIS Studio's Live Data Viewer) is the results grid with a live
  // source, so its menu is this one: Copy, Select All, Save, Sort (a snapshot table that sorts: outputLiveSortable),
  // Fit Column, Filter Column Values and Clear Filters (a source that filters columns: outputLiveFilterable) and White
  // space act on it (outputView 'live'), with these keys (outputGridFocus); the result-set items hide.
  'output.copy': {
    title: 'Copy', category: 'Query', icon: 'copy', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keybindings: [{ key: 'mod+c', when: 'outputGridFocus' }], menus: [{ menu: 'output.context', group: '1_copy', order: 1, mnemonic: 'c' }]
  },
  'output.copyWithHeaders': {
    title: 'Copy with Headers', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keybindings: [{ key: 'mod+shift+c', when: 'outputGridFocus' }], menus: [{ menu: 'output.context', group: '1_copy', order: 2, mnemonic: 'h', when: "outputView == 'grid' || outputView == 'live'" }]
  },
  'output.copyRaw': {
    title: 'Copy Raw', category: 'Query', icon: 'copy', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keywords: ['copy', 'raw', 'newlines', 'crlf', 'lf', 'tabs', 'whitespace', 'verbatim'],
    menus: [{ menu: 'output.copySpecial', group: '0_raw', order: 1, mnemonic: 'r' }]
  },
  'output.copyAsQuotedTsv': {
    title: 'Copy as Quoted TSV (Excel)', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keywords: ['copy', 'excel', 'sheets', 'quoted', 'tsv', 'multiline'],
    menus: [{ menu: 'output.copySpecial', group: '1_formats', order: 1, title: 'Copy as Quoted TSV (Excel)', mnemonic: 'q' }]
  },
  'output.copyAsCsv': {
    title: 'Copy as CSV', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keywords: ['copy', 'csv', 'comma', 'spreadsheet'],
    menus: [{ menu: 'output.copySpecial', group: '1_formats', order: 2, title: 'Copy as CSV', mnemonic: 'c' }]
  },
  'output.copyAsJson': {
    title: 'Copy as JSON', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keywords: ['copy', 'json'],
    menus: [{ menu: 'output.copySpecial', group: '1_formats', order: 3, title: 'Copy as JSON', mnemonic: 'j' }]
  },
  'output.copyAsSqlIn': {
    title: 'Copy as SQL IN', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keywords: ['copy', 'sql', 'in', 'filter'],
    menus: [{ menu: 'output.copySpecial', group: '2_sql', order: 1, title: 'Copy as SQL IN', mnemonic: 'i' }]
  },
  'output.copyAsSqlInDistinct': {
    title: 'Copy as SQL IN (Distinct)', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keywords: ['copy', 'sql', 'in', 'distinct'],
    menus: [{ menu: 'output.copySpecial', group: '2_sql', order: 2, title: 'Copy as SQL IN (Distinct)', mnemonic: 'd' }]
  },
  'output.copyAsSqlInsert': {
    title: 'Copy as INSERT INTO', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keywords: ['copy', 'sql', 'insert', 'values'],
    menus: [{ menu: 'output.copySpecial', group: '2_sql', order: 3, title: 'Copy as INSERT INTO', mnemonic: 'n' }]
  },
  'output.copyAsMarkdown': {
    title: 'Copy as Markdown Table', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.copy'],
    keywords: ['copy', 'markdown', 'table'],
    menus: [{ menu: 'output.copySpecial', group: '3_markup', order: 1, title: 'Copy as Markdown Table', mnemonic: 'm' }]
  },
  'output.copyColumnName': {
    title: 'Copy Column Name', category: 'Query', icon: 'copy', palette: false, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'output.context', group: '1_copy', order: 5, mnemonic: 'y', when: "outputView == 'grid' || outputView == 'live'" }]
  },
  'output.selectAll': {
    title: 'Select All', category: 'Query', palette: false, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+a', when: 'outputGridFocus || messagesFocus' }], menus: [{ menu: 'output.context', group: '2_select', order: 1, mnemonic: 'a' }]
  },
  // The grid the menu was opened for, else the focused grid, else the grid that last had focus (the only one, often).
  'output.saveResultsAs': {
    title: 'Save Results As…', category: 'Query', icon: 'save-as', keywords: ['export', 'csv', 'json', 'tab', 'grid', 'excel', 'xlsx'], providers: both, workspaces: bothWorkspaces, methods: ['results.export'],
    keybindings: [{ key: 'mod+s', when: 'outputGridFocus' }], menus: [{ menu: 'output.context', group: '3_save', order: 1, mnemonic: 'v', when: "outputView == 'grid' || outputView == 'live'" }, { menu: 'output.tools', group: '5_compare', order: 9, mnemonic: 'v', when: 'resultsGridComparison' }]
  },
  // Frees the active query's results in the backend; Messages stay.
  'output.closeResults': {
    title: 'Close Results', category: 'Query', icon: 'clear-all', keywords: ['free', 'memory', 'release', 'clear'], precondition: '!documentBusy', providers: both, methods: ['results.close'],
    unavailableHint: 'There are no results to close, or the query is still running (for BigQuery, until its job has started).',
    menus: [{ menu: 'output.context', group: 'z_close', order: 2, mnemonic: 'l', when: "outputView != 'live' && !outputGridBare && !outputGridHeader" }, { menu: 'output.tools', group: 'z_close', order: 1, mnemonic: 'l' }]
  },
  // Closes the view the grid shows (ResultsService.removeEntry): a Table closes its group, its Pivot with it; a Pivot or a
  // comparison closes alone.
  'output.closeResult': {
    title: 'Close Result', category: 'Query', icon: 'close', keywords: ['close', 'result', 'pivot', 'comparison', 'group', 'free', 'memory', 'release'], precondition: '!documentBusy', providers: both, methods: ['results.close'],
    unavailableHint: 'There is no result to close, or the query is still running.',
    menus: [{ menu: 'output.context', group: 'z_close', order: 1, title: 'Close Just This Result', mnemonic: 'j', when: "outputView == 'grid' && !outputGridBare" }]
  },
  // The results toolbar's White space choices; each turns the grid's marks off when it is already on (queryResults.grid.whitespace).
  'output.showSpaces': {
    title: 'Show Spaces and Tabs in Results', category: 'Query', icon: 'whitespace', keywords: ['whitespace', 'spaces', 'tabs', 'grid'], toggled: 'resultsWhitespaceSpaces', providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'output.viewMenu', group: '1_text', order: 1, title: 'Show Spaces and Tabs', mnemonic: 'b', when: "(outputView == 'grid' || outputView == 'live') && !outputGridHeader" }, { menu: 'output.tools', group: '4_text', order: 1, title: 'Show Spaces and Tabs', mnemonic: 's' }]
  },
  'output.showAllWhitespace': {
    title: 'Show All White Space in Results', category: 'Query', icon: 'whitespace', keywords: ['whitespace', 'crlf', 'nbsp', 'invisible', 'grid'], providers: both, workspaces: bothWorkspaces,
    toggled: 'resultsWhitespaceAll', menus: [{ menu: 'output.viewMenu', group: '1_text', order: 2, title: 'Show All White Space', mnemonic: 'w', when: "(outputView == 'grid' || outputView == 'live') && !outputGridHeader" }, { menu: 'output.tools', group: '4_text', order: 2, title: 'Show All White Space', mnemonic: 'w' }]
  },
  // Sorting a grid (results.view): the menu's column, else the active cell's. Sort replaces the grid's sort; Then Sort adds
  // the column as a further key. A header's sort button does the same with a click, and Shift+click (grid.addSortKey).
  'output.sortAscending': {
    title: 'Sort Ascending', category: 'Query', icon: 'arrow-up', keywords: ['order', 'sort', 'asc', 'grid', 'column'], palette: false, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'output.context', group: '2_sort', order: 1, mnemonic: 'o', when: "outputView == 'grid' || outputLiveSortable" }]
  },
  'output.sortDescending': {
    title: 'Sort Descending', category: 'Query', icon: 'arrow-down', keywords: ['order', 'sort', 'desc', 'grid', 'column'], palette: false, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'output.context', group: '2_sort', order: 2, mnemonic: 'd', when: "outputView == 'grid' || outputLiveSortable" }]
  },
  'output.thenSortAscending': {
    title: 'Then Sort Ascending', category: 'Query', keywords: ['order', 'sort', 'secondary', 'grid', 'column'], palette: false, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'output.thenSort', group: '1_sort', order: 1, mnemonic: 'a', when: "outputView == 'grid' || outputLiveSortable" }]
  },
  'output.thenSortDescending': {
    title: 'Then Sort Descending', category: 'Query', keywords: ['order', 'sort', 'secondary', 'grid', 'column'], palette: false, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'output.thenSort', group: '1_sort', order: 2, mnemonic: 'd', when: "outputView == 'grid' || outputLiveSortable" }]
  },
  'output.clearSort': {
    title: 'Clear Sort', category: 'Query', keywords: ['order', 'unsort', 'original', 'grid'], palette: false, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'output.context', group: '2_sort', order: 5, mnemonic: 'r', when: "outputView == 'grid' || outputLiveSortable" }]
  },
  'output.fitColumn': {
    title: 'Fit Column', category: 'Query', keywords: ['resize', 'width', 'autosize'], palette: false, providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'output.context', group: '2_width', order: 1, mnemonic: 'i', when: "outputView == 'grid' || outputView == 'live'" }]
  },
  // Column pinning (freeze on left), column visibility toggles, reordering and jump picker (column-layout.ts).
  'output.columnPicker': {
    title: 'Choose Columns…', category: 'Query', icon: 'choose-columns', keywords: ['columns', 'column', 'picker', 'visibility', 'hide', 'show', 'pin', 'freeze', 'reorder', 'jump', 'grid'], providers: both,
    menus: [
      { menu: 'output.columnsMenu', group: '3_picker', order: 1, mnemonic: 'c', when: "outputView == 'grid' && !outputGridBare && !resultsGridTransposed" },
      { menu: 'output.tools', group: '2_view', order: 8 }
    ]
  },
  'output.pinColumn': {
    title: 'Pin or Unpin Column', category: 'Query', icon: 'pin', keywords: ['pin', 'unpin', 'freeze', 'column', 'left', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.columnsMenu', group: '1_pin', order: 1, title: 'Pin / Unpin Column', mnemonic: 'p', when: "outputView == 'grid' && !outputGridBare && !resultsGridTransposed" }]
  },
  'output.pinColumnsUpToHere': {
    title: 'Pin Columns Up to Here', category: 'Query', icon: 'pin', keywords: ['pin', 'freeze', 'columns', 'up', 'left', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.columnsMenu', group: '1_pin', order: 2, mnemonic: 'u', when: "outputView == 'grid' && !outputGridBare && !resultsGridTransposed" }]
  },
  'output.unpinAllColumns': {
    title: 'Unpin All Columns', category: 'Query', icon: 'pin', keywords: ['unpin', 'unfreeze', 'columns', 'reset', 'grid'], providers: both,
    menus: [{ menu: 'output.columnsMenu', group: '1_pin', order: 3, mnemonic: 'a', when: "outputView == 'grid' && !outputGridBare && !resultsGridTransposed" }]
  },
  'output.hideColumn': {
    title: 'Hide Column', category: 'Query', icon: 'eye-closed', keywords: ['hide', 'column', 'visibility', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.columnsMenu', group: '2_visibility', order: 1, mnemonic: 'h', when: "outputView == 'grid' && !outputGridBare && !resultsGridTransposed" }]
  },
  'output.showAllColumns': {
    title: 'Show All Columns', category: 'Query', icon: 'eye', keywords: ['show', 'all', 'columns', 'unhide', 'visibility', 'grid'], providers: both,
    menus: [{ menu: 'output.columnsMenu', group: '2_visibility', order: 2, mnemonic: 's', when: "outputView == 'grid' && !outputGridBare && !resultsGridTransposed" }]
  },
  'output.revealError': {
    title: 'Go to Error Line', category: 'Query', icon: 'go-to-file', palette: false, precondition: '!documentBusy', providers: both,
    unavailableHint: 'The error has no location in this query, or the query text has changed since execution.'
  },
  // Search in results (the results toolbar's search box, results.search): Find in Results puts the focus in the box, as
  // Ctrl+F does in a grid; Find Next and Previous step through the matches of every grid, as F3 and Shift+F3 do there.
  'output.find': {
    title: 'Find in Results', category: 'Query', icon: 'search', keywords: ['search', 'find', 'grid', 'values', 'columns', 'filter'], providers: both, methods: ['results.search'],
    keybindings: [{ key: 'mod+f', when: 'outputGridFocus' }]
  },
  'output.findNext': {
    title: 'Find Next in Results', category: 'Query', keywords: ['search', 'next', 'match', 'grid'], precondition: 'hasResultSets', unavailableHint: 'Execute a query that returns results first.', providers: both, methods: ['results.search'],
    keybindings: [{ win: 'f3', linux: 'f3', mac: 'mod+g', when: 'outputGridFocus' }, { mac: 'f3', when: 'outputGridFocus' }]
  },
  'output.findPrevious': {
    title: 'Find Previous in Results', category: 'Query', keywords: ['search', 'previous', 'match', 'grid'], precondition: 'hasResultSets', unavailableHint: 'Execute a query that returns results first.', providers: both, methods: ['results.search'],
    keybindings: [{ win: 'shift+f3', linux: 'shift+f3', mac: 'mod+shift+g', when: 'outputGridFocus' }, { mac: 'shift+f3', when: 'outputGridFocus' }]
  },
  // Filtering a grid (results.view, results PR 4): by the selected cells, one filter a column they cover (their values, other values, or the
  // range from their lowest to their highest, equal as the column's collation says), without NULL in the active cell's
  // column, or to the rows that repeat in the selected columns or in every column. Filters show in the result's caption,
  // where each comes off on its own; Clear Filters takes them all off.
  // The header funnel's popover (results.distinct, results PR 4b): the column's distinct values with their counts as a
  // checklist, and custom conditions; Alt+Down in a grid opens it for the active cell's column, as Excel's filter list does.
  'output.filterColumnValues': {
    title: 'Filter Column Values…', category: 'Query', icon: 'filter', keywords: ['filter', 'funnel', 'distinct', 'values', 'checklist', 'where', 'grid', 'column'], palette: false, providers: both, workspaces: bothWorkspaces, methods: ['results.distinct'],
    keybindings: [{ key: 'alt+down', when: 'outputGridFocus' }],
    menus: [{ menu: 'output.filter', group: '0_column', order: 1, mnemonic: 'v', when: "outputView == 'grid' || outputLiveFilterable" }]
  },
  'output.filterSelection': {
    title: 'Filter for Selected Values', category: 'Query', icon: 'filter', keywords: ['filter', 'in', 'equal', 'where', 'values', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.filter', group: '1_values', order: 1, mnemonic: 's', when: "outputView == 'grid'" }]
  },
  'output.excludeSelection': {
    title: 'Exclude Selected Values', category: 'Query', keywords: ['filter', 'not', 'exclude', 'where', 'values', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.filter', group: '1_values', order: 2, mnemonic: 'e', when: "outputView == 'grid'" }]
  },
  'output.filterBetween': {
    title: 'Filter Between Lowest and Highest Selected', category: 'Query', keywords: ['filter', 'between', 'range', 'min', 'max', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.filter', group: '1_values', order: 3, mnemonic: 'b', when: "outputView == 'grid'" }]
  },
  'output.excludeNulls': {
    title: 'Exclude NULLs', category: 'Query', keywords: ['filter', 'null', 'nulls', 'exclude', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.filter', group: '2_nulls', order: 1, mnemonic: 'n', when: "outputView == 'grid'" }]
  },
  'output.filterDuplicates': {
    title: 'Filter for Duplicates in Selected Columns', category: 'Query', keywords: ['filter', 'duplicates', 'repeated', 'group', 'having', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.filter', group: '3_duplicates', order: 1, mnemonic: 'd', when: "outputView == 'grid'" }]
  },
  'output.filterDuplicateRows': {
    title: 'Filter for Duplicate Rows', category: 'Query', keywords: ['filter', 'duplicates', 'repeated', 'rows', 'distinct', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.filter', group: '3_duplicates', order: 2, mnemonic: 'r', when: "outputView == 'grid'" }]
  },
  // Keep Selected Rows (grouped results PR 4): a filter of the rows the selection covers, whatever their values, at most
  // limits.transpose.maxRows of them. A grid has one; a new one replaces it.
  'output.keepSelectedRows': {
    title: 'Keep Selected Rows', category: 'Query', icon: 'filter', keywords: ['filter', 'keep', 'selected', 'rows', 'only', 'subset', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.filter', group: '3_rows', order: 1, mnemonic: 'k', when: "outputView == 'grid'" }]
  },
  // Ctrl+Shift+L: Excel's key that turns a sheet's filters off.
  'output.clearFilters': {
    title: 'Clear Filters', category: 'Query', icon: 'clear-all', keywords: ['filter', 'unfilter', 'all', 'remove', 'reset', 'grid'], palette: false, providers: both, workspaces: bothWorkspaces,
    keybindings: [{ key: 'mod+shift+l', when: 'outputGridFocus' }],
    menus: [{ menu: 'output.filter', group: '4_clear', order: 1, mnemonic: 'c', when: "outputView == 'grid' || outputLiveFilterable" }]
  },
  // The results toolbar's Sort text by choices (queryResults.grid.sortText); each goes back to Value when it is already on.
  'output.sortTextByChars': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Sort Text by Length in Characters', category: 'Query', icon: 'symbol-ruler', keywords: ['sort', 'length', 'len', 'characters', 'text', 'grid'], toggled: 'resultsSortTextChars', menus: [{ menu: 'output.tools', group: '4_text', order: 3, mnemonic: 'r' }], providers: both
  },
  'output.sortTextByBytes': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Sort Text by Length in Bytes', category: 'Query', icon: 'symbol-ruler', keywords: ['sort', 'length', 'datalength', 'bytes', 'text', 'binary', 'grid'], toggled: 'resultsSortTextBytes', menus: [{ menu: 'output.tools', group: '4_text', order: 4, mnemonic: 'y' }], providers: both
  },
  // Highlights (results PR 8): the selected rows of a grid whose result has every row take a colour, kept on each row by its
  // identity (a unique key column, else the whole row) through sorts and re-runs. Highlight Rows uses the last colour
  // picked (yellow at first); a colour every selected row already has comes off.
  'output.highlightRows': {
    title: 'Highlight Rows', category: 'Query', icon: 'symbol-color', keywords: ['highlight', 'mark', 'color', 'row', 'grid', 'flag'], palette: false, providers: both,
    keybindings: [{ key: 'mod+shift+h', when: 'outputGridFocus' }]
  },
  'output.highlightYellow': {
    title: 'Highlight Rows Yellow', category: 'Query', icon: 'highlight-yellow', keywords: ['highlight', 'mark', 'color', 'yellow', 'row', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.highlight', group: '1_colors', order: 1, title: 'Yellow', mnemonic: 'y', when: "outputView == 'grid'" }]
  },
  'output.highlightGreen': {
    title: 'Highlight Rows Green', category: 'Query', icon: 'highlight-green', keywords: ['highlight', 'mark', 'color', 'green', 'row', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.highlight', group: '1_colors', order: 2, title: 'Green', mnemonic: 'g', when: "outputView == 'grid'" }]
  },
  'output.highlightBlue': {
    title: 'Highlight Rows Blue', category: 'Query', icon: 'highlight-blue', keywords: ['highlight', 'mark', 'color', 'blue', 'row', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.highlight', group: '1_colors', order: 3, title: 'Blue', mnemonic: 'b', when: "outputView == 'grid'" }]
  },
  'output.highlightPurple': {
    title: 'Highlight Rows Purple', category: 'Query', icon: 'highlight-purple', keywords: ['highlight', 'mark', 'color', 'purple', 'row', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.highlight', group: '1_colors', order: 4, title: 'Purple', mnemonic: 'p', when: "outputView == 'grid'" }]
  },
  'output.highlightRed': {
    title: 'Highlight Rows Red', category: 'Query', icon: 'highlight-red', keywords: ['highlight', 'mark', 'color', 'red', 'row', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.highlight', group: '1_colors', order: 5, title: 'Red', mnemonic: 'r', when: "outputView == 'grid'" }]
  },
  'output.clearHighlight': {
    title: 'Clear Highlight', category: 'Query', keywords: ['highlight', 'unmark', 'row', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.highlight', group: '2_clear', order: 1, mnemonic: 'c', when: "outputView == 'grid'" }]
  },
  'output.clearAllHighlights': {
    title: 'Clear All Highlights', category: 'Query', icon: 'clear-all', keywords: ['highlight', 'unmark', 'reset', 'grid'], palette: false, providers: both,
    menus: [{ menu: 'output.highlight', group: '2_clear', order: 2, mnemonic: 'a', when: "outputView == 'grid'" }]
  },
  // Compares the grid's result with the run's result before it (results.diff) and adds their unified diff as a result.
  'output.compareWithPrevious': {
    title: 'Compare with Previous Result', category: 'Query', icon: 'git-compare', keywords: ['diff', 'compare', 'difference', 'changes', 'grid', 'result'], providers: both, methods: ['results.diff'],
    menus: [{ menu: 'output.context', group: '2_sort', order: 8, mnemonic: 'm', when: "outputView == 'grid' && !outputGridBare" }]
  },
  // Opens the Compare popover (CompareService) on the grid's Table, else the focused one: another group's Table of the run
  // that shares a column is picked as the old side, the popover can swap them, and Compare adds their diff (results.diff) as
  // a comparison. Tables only: never a Pivot, a comparison, a plan set or a Peek grid. Its access key in the
  // grid menu is p, so Copy Column Name takes y and Transpose n.
  'output.compare': {
    title: 'Compare Results…', category: 'Query', icon: 'git-compare', keywords: ['diff', 'compare', 'difference', 'changes', 'grid', 'result', 'table', 'pick', 'swap', 'baseline', 'crosstab'], providers: both, methods: ['results.diff'],
    menus: [{ menu: 'output.context', group: '2_sort', order: 9, mnemonic: 'p', when: "outputView == 'grid' && !outputGridBare && !outputGridHeader" }, { menu: 'output.tools', group: '2_view', order: 2, mnemonic: 'c' }]
  },
  // Pins a complete in-memory result Table as an immutable baseline under the backend's bounded BaselineBudget (max 8, 25% of result memory)
  // so it survives tab re-execution and can be compared from any query tab. Disabled on windowed BigQuery results (REMOTE_RESULT).
  'output.pinBaseline': {
    title: 'Pin as Baseline…', category: 'Query', icon: 'pin', keywords: ['pin', 'baseline', 'snapshot', 'compare', 'diff', 'crosstab', 'grid', 'result', 'table'], providers: both, methods: ['results.pinBaseline'],
    menus: [{ menu: 'output.context', group: '2_sort', order: 10, when: "outputView == 'grid' && !outputGridBare && !outputGridHeader" }, { menu: 'output.tools', group: '2_view', order: 3 }]
  },
  // Opens the pivot builder on the grid's group (PivotService); Build Pivot there shows the pivot (results.pivot) under
  // the group's Table, in place of the Pivot it had. Offered for a Table or its Pivot, never for a Peek grid.
  'output.pivot': {
    title: 'Pivot Results…', category: 'Query', icon: 'pivot', keywords: ['pivot', 'group', 'aggregate', 'summarize', 'crosstab', 'count', 'sum', 'average', 'grid', 'result'], providers: both, methods: ['results.pivot'],
    menus: [{ menu: 'output.pivotMenu', group: '1_pivot', order: 1, mnemonic: 'p', when: "outputView == 'grid' && !outputGridBare && !outputGridHeader" }, { menu: 'output.tools', group: '2_view', order: 1, mnemonic: 'p' }]
  },
  // A group's Pivot is out of date once its Table's filters differ from those its last build read; Update builds it again
  // from its own recipe over the Table as filtered now, replacing it atomically (the old one stays until the new one is
  // built). The Pivot's caption offers it beside its Out of date mark, and the grid menu's Pivot submenu
  // after Pivot Results…, except on a column's header: alone there it would mostly be a dimmed submenu that cannot open.
  'output.updatePivot': {
    title: 'Update Pivot', category: 'Query', icon: 'refresh', keywords: ['pivot', 'update', 'rebuild', 'refresh', 'outdated', 'stale', 'filters', 'grid', 'result'], providers: both, methods: ['results.pivot'],
    menus: [{ menu: 'output.pivotMenu', group: '1_pivot', order: 2, mnemonic: 'u', when: "outputView == 'grid' && !outputGridBare && !outputGridHeader" }]
  },
  // Transposed is a way a grid is drawn, kept with the view and stored nowhere (ResultsService.setOrientation): the result's
  // columns as rows and its first limits.transpose.maxRows rows as columns, following its sort and filters. Transpose
  // Results turns it on and off; Selected Rows keeps the selected rows (Keep Selected Rows) and turns it on; Using Column
  // as Headers heads the drawn columns with a column's values (the menu's column, else the active cell's) and turns it on;
  // Choose Headers picks that column, or row numbers again, from a list.
  'output.transpose': {
    title: 'Transpose Results', category: 'Query', icon: 'transpose', keywords: ['transpose', 'transposed', 'rotate', 'swap', 'flip', 'columns', 'rows', 'record', 'grid', 'result', 'orientation'], toggled: 'resultsGridTransposed', providers: both,
    menus: [{ menu: 'output.transposeMenu', group: '1_rows', order: 1, title: 'Transposed', mnemonic: 't', when: 'outputGridTransposable' }, { menu: 'output.tools', group: '2_view', order: 4, title: 'Transposed', mnemonic: 't' }]
  },
  // A windowed BigQuery result of a finished run read into result memory (results.remoteQuery `load`), in place: its grid's
  // strip offers it too, and Stop while it runs.
  'output.loadIntoMemory': {
    title: 'Load into Memory', category: 'Query', icon: 'cloud-download', keywords: ['bigquery', 'windowed', 'load', 'memory', 'remote', 'rows', 'grid', 'result'], providers: ['bigquery'], methods: ['results.remoteQuery'],
    menus: [{ menu: 'output.tools', group: '2_view', order: 6, mnemonic: 'i', when: 'outputToolsBigQuery' }]
  },
  // Some rows of a windowed BigQuery result read into a new result in memory (results.remoteQuery `sample`): its first rows,
  // free, or a random sample, billed after its estimate. The dialog asks how many and how. A comparison is never windowed,
  // so its menu leaves it out (and Match Rows By keeps its M).
  'output.loadSample': {
    title: 'Load Sample…', category: 'Query', icon: 'beaker', keywords: ['bigquery', 'windowed', 'sample', 'tablesample', 'random', 'first', 'rows', 'memory', 'remote', 'grid', 'result'], providers: ['bigquery'], methods: ['results.remoteQuery'],
    menus: [{ menu: 'output.tools', group: '2_view', order: 7, mnemonic: 'm', when: 'outputToolsBigQuery && !resultsGridComparison' }]
  },
  'output.transposeSelectedRows': {
    title: 'Transpose Selected Rows', category: 'Query', icon: 'transpose', keywords: ['transpose', 'rotate', 'record', 'selected', 'rows', 'details', 'keep', 'grid'], providers: both,
    menus: [{ menu: 'output.transposeMenu', group: '1_rows', order: 2, title: 'Selected Rows', mnemonic: 's', when: 'outputGridTransposable' }]
  },
  'output.transposeWithHeaders': {
    title: 'Transpose Using Column as Headers', category: 'Query', icon: 'transpose', keywords: ['transpose', 'rotate', 'headers', 'names', 'column', 'grid'], providers: both,
    menus: [{ menu: 'output.transposeMenu', group: '2_headers', order: 1, title: 'Using Column as Headers', mnemonic: 'h', when: 'outputGridTransposable' }]
  },
  'output.transposeChooseHeaders': {
    title: 'Choose Headers for Transposed Results…', category: 'Query', icon: 'transpose', keywords: ['transpose', 'transposed', 'headers', 'names', 'column', 'row', 'number', 'grid'], providers: both,
    menus: [{ menu: 'output.transposeMenu', group: '2_headers', order: 2, title: 'Choose Headers…', mnemonic: 'c', when: 'outputGridTransposable' }, { menu: 'output.tools', group: '2_view', order: 5, title: 'Choose Headers…', mnemonic: 'h', when: 'resultsGridTransposed' }]
  },
  'output.compareWithPreviousExact': {
    title: 'Compare with Previous Result (Exact Text)', category: 'Query', icon: 'git-compare', keywords: ['diff', 'compare', 'difference', 'case', 'collation', 'exact', 'grid'], providers: both, methods: ['results.diff']
  },
  // The focused comparison's toolbar controls, in More results tools (where they go when a narrow pane folds them away)
  // and the palette. Each that runs the comparison again changes it in place (CompareService.replace), and while one of its
  // inputs is closed it is unavailable and says which (D10). Match Rows By opens the match menu beside the More button.
  'output.compareMatch': {
    title: 'Match Rows By…', category: 'Query', icon: 'key', keywords: ['compare', 'diff', 'match', 'key', 'keys', 'columns', 'composite', 'position', 'pair', 'rows'], providers: both, methods: ['results.diff'],
    menus: [{ menu: 'output.tools', group: '5_compare', order: 1, mnemonic: 'm', when: 'resultsGridComparison' }]
  },
  'output.compareChangesOnly': {
    title: 'Changes Only', category: 'Query', icon: 'filter', keywords: ['compare', 'diff', 'changes', 'only', 'rows', 'unchanged', 'hide', 'context', 'all'], toggled: 'comparisonChangesOnly', providers: both, methods: ['results.diff'],
    menus: [{ menu: 'output.tools', group: '5_compare', order: 2, mnemonic: 'e', when: 'resultsGridComparison' }]
  },
  'output.compareOneRow': {
    title: 'One Row per Entry', category: 'Query', icon: 'git-compare', keywords: ['compare', 'diff', 'one', 'row', 'entry', 'unified', 'two', 'rows'], toggled: 'comparisonOneRow', providers: both, methods: ['results.diff'],
    menus: [{ menu: 'output.tools', group: '5_compare', order: 3, mnemonic: 'n', when: 'resultsGridComparison' }]
  },
  'output.compareExactText': {
    title: 'Exact Text', category: 'Query', icon: 'case-sensitive', keywords: ['compare', 'diff', 'exact', 'case', 'collation', 'trailing', 'spaces', 'text'], toggled: 'comparisonExactText', providers: both, methods: ['results.diff'],
    menus: [{ menu: 'output.tools', group: '5_compare', order: 4, mnemonic: 'x', when: 'resultsGridComparison' }]
  },
  'output.compareSwapSides': {
    title: 'Swap Sides', category: 'Query', icon: 'arrow-swap', keywords: ['compare', 'diff', 'swap', 'sides', 'old', 'new', 'reverse'], providers: both, methods: ['results.diff'],
    menus: [{ menu: 'output.tools', group: '5_compare', order: 5, mnemonic: 'a', when: 'resultsGridComparison' }]
  },
  'output.compareGoToOld': {
    title: 'Go to Old Result', category: 'Query', icon: 'arrow-left', keywords: ['compare', 'diff', 'old', 'side', 'input', 'result', 'go'], providers: both,
    menus: [{ menu: 'output.tools', group: '5_compare', order: 6, mnemonic: 'd', when: 'resultsGridComparison' }]
  },
  'output.compareGoToNew': {
    title: 'Go to New Result', category: 'Query', icon: 'arrow-right', keywords: ['compare', 'diff', 'new', 'side', 'input', 'result', 'go'], providers: both,
    menus: [{ menu: 'output.tools', group: '5_compare', order: 7, mnemonic: 'u', when: 'resultsGridComparison' }]
  },
  // Moving between a comparison's differences (CompareService.navigate): the next or previous change unit from the active
  // cell, wrapping round, said as "Change 2 of 31" in the comparison's live region. Alt+F5 as in VS Code's diff editor (F8
  // is Show Object Explorer), only with the focus in a results grid; the palette and the menus work from anywhere. Go to
  // Possible Match selects the row a removed or added row looks like (? in its row header).
  'output.compareNextDifference': {
    title: 'Go to Next Difference', category: 'Query', icon: 'arrow-down', keywords: ['compare', 'diff', 'next', 'difference', 'change', 'navigate', 'jump', 'step'], precondition: 'resultsGridComparison', providers: both, methods: ['results.diffSeek'],
    keybindings: [{ key: 'alt+f5', when: 'outputGridFocus && resultsGridComparison' }],
    menus: [{ menu: 'output.context', group: '3_compare', order: 1, mnemonic: 'x', when: 'outputGridComparison' }, { menu: 'output.tools', group: '5_compare', order: 10, when: 'resultsGridComparison' }]
  },
  'output.comparePreviousDifference': {
    title: 'Go to Previous Difference', category: 'Query', icon: 'arrow-up', keywords: ['compare', 'diff', 'previous', 'difference', 'change', 'navigate', 'jump', 'step', 'back'], precondition: 'resultsGridComparison', providers: both, methods: ['results.diffSeek'],
    keybindings: [{ key: 'alt+shift+f5', when: 'outputGridFocus && resultsGridComparison' }],
    menus: [{ menu: 'output.context', group: '3_compare', order: 2, when: 'outputGridComparison' }, { menu: 'output.tools', group: '5_compare', order: 11, when: 'resultsGridComparison' }]
  },
  'output.compareGoToPossibleMatch': {
    title: 'Go to Possible Match', category: 'Query', icon: 'link', keywords: ['compare', 'diff', 'possible', 'match', 'partner', 'look', 'alike', 'key', 'row'], precondition: 'comparisonRowHasPartner', providers: both, methods: ['results.diffSeek'],
    menus: [{ menu: 'output.context', group: '3_compare', order: 3, when: 'outputGridComparison' }]
  },
  // Cell preview panel (queryResults.grid.cellPreview, cellPreviewPosition): inspects strings, JSON, XML, structs and arrays in a read-only Monaco editor.
  'output.previewCell': {
    title: 'Preview Cell', category: 'Query', icon: 'eye', keywords: ['preview', 'cell', 'inspect', 'json', 'xml', 'struct', 'array', 'string', 'multiline'], palette: false, providers: both,
    menus: [{ menu: 'output.context', group: '1_preview', order: 1, when: "outputView == 'grid' && !outputGridBare && !outputGridHeader" }]
  },
  'output.toggleCellPreview': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Cell Preview Panel', category: 'Query', icon: 'eye', keywords: ['show', 'preview', 'cell', 'inspect', 'json', 'xml', 'struct', 'array', 'string', 'panel'], providers: both,
    toggled: 'resultsCellPreview', menus: [{ menu: 'output.viewMenu', group: '2_show', order: 1, mnemonic: 'c', when: "outputView == 'grid' && !outputGridBare && !outputGridHeader" }, { menu: 'output.tools', group: '3_show', order: 1 }]
  },
  'output.closeCellPreview': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Close Cell Preview', category: 'Query', icon: 'close', keywords: ['preview', 'cell', 'close', 'hide', 'panel'], providers: both, palette: false,
    menus: [{ menu: 'output.preview.context', group: 'z_close', order: 1, mnemonic: 'c' }]
  },
  'output.toggleCellPreviewLeft': {
    title: 'Cell Preview: Dock on Left', category: 'Query', icon: 'dock-left', keywords: ['preview', 'cell', 'side', 'left', 'right', 'dock', 'move', 'position', 'panel'], providers: both,
    toggled: 'resultsCellPreviewLeft', menus: [{ menu: 'output.tools', group: '3_show', order: 2 }]
  },
  'output.moveCellPreviewLeft': {
    title: 'Cell Preview: Move to Left', category: 'Query', icon: 'dock-left', keywords: ['preview', 'cell', 'side', 'left', 'dock', 'move'], providers: both, palette: false,
    menus: [{ menu: 'output.preview.context', group: '1_dock', order: 1, title: 'Move to Left', mnemonic: 'm', when: '!resultsCellPreviewLeft' }]
  },
  'output.moveCellPreviewRight': {
    title: 'Cell Preview: Move to Right', category: 'Query', icon: 'dock-right', keywords: ['preview', 'cell', 'side', 'right', 'dock', 'move'], providers: both, palette: false,
    menus: [{ menu: 'output.preview.context', group: '1_dock', order: 2, title: 'Move to Right', mnemonic: 'm', when: 'resultsCellPreviewLeft' }]
  },
  // The results toolbar's Column Profile and Row Size toggles (queryResults.grid.columnProfile, queryResults.grid.rowSize).
  'output.toggleColumnProfile': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Column Profile', category: 'Query', icon: 'graph', keywords: ['show', 'profile', 'stats', 'statistics', 'distinct', 'nulls', 'histogram', 'grid', 'column'], providers: both, methods: ['results.profile'],
    toggled: 'resultsColumnProfile', menus: [{ menu: 'output.viewMenu', group: '2_show', order: 2, mnemonic: 'f', when: "outputView == 'grid' && !outputGridBare" }, { menu: 'output.tools', group: '3_show', order: 3, mnemonic: 'f' }]
  },
  // The column profile's Close button and its menu's Close Column Profile: a plain command, never drawn checked, as the toggle is.
  'output.closeColumnProfile': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Close Column Profile', category: 'Query', icon: 'close', keywords: ['profile', 'close', 'hide', 'panel'], providers: both, palette: false,
    menus: [{ menu: 'output.profile.context', group: 'z_close', order: 1, mnemonic: 'c' }]
  },
  // The column profile's Selected Columns Only button (queryResults.grid.columnProfileSelectedOnly); Ctrl+hover on the panel
  // (gestures.ts output.profilePeekHover) shows the other list while held.
  'output.toggleProfileSelectedColumns': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Column Profile: Selected Columns Only', category: 'Query', icon: 'filter', keywords: ['profile', 'selected', 'selection', 'columns', 'filter', 'peek', 'stats'], providers: both, methods: ['results.profile'],
    toggled: 'resultsProfileSelectedOnly', menus: [{ menu: 'output.tools', group: '3_show', order: 4, mnemonic: 'o' }, { menu: 'output.profile.context', group: '2_list', order: 1, title: 'Selected Columns Only', mnemonic: 'o' }]
  },
  // Which side of the results the column profile docks on (queryResults.grid.columnProfilePosition): the panel head's Move
  // button runs the toggle, its right-click menu offers the move to the other side, and Pivot stays on the right.
  'output.toggleProfileLeft': {
    title: 'Column Profile: Dock on Left', category: 'Query', icon: 'dock-left', keywords: ['profile', 'side', 'left', 'right', 'dock', 'move', 'position', 'panel'], providers: both,
    toggled: 'resultsProfileLeft', menus: [{ menu: 'output.tools', group: '3_show', order: 5 }]
  },
  'output.moveProfileLeft': {
    title: 'Column Profile: Move to Left', category: 'Query', icon: 'dock-left', keywords: ['profile', 'side', 'left', 'dock', 'move'], providers: both, palette: false,
    menus: [{ menu: 'output.profile.context', group: '1_dock', order: 1, title: 'Move to Left', mnemonic: 'm', when: '!resultsProfileLeft' }]
  },
  'output.moveProfileRight': {
    title: 'Column Profile: Move to Right', category: 'Query', icon: 'dock-right', keywords: ['profile', 'side', 'right', 'dock', 'move'], providers: both, palette: false,
    menus: [{ menu: 'output.profile.context', group: '1_dock', order: 2, title: 'Move to Right', mnemonic: 'm', when: 'resultsProfileLeft' }]
  },
  // The results toolbar's layout toggle (queryResults.grid.layout): every result stacked, or one at a time under tabs.
  'output.toggleResultsTabs': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Results as Tabs', category: 'Query', icon: 'window', keywords: ['show', 'tabs', 'stacked', 'stack', 'groups', 'results', 'one', 'grid'], providers: both,
    toggled: 'resultsTabs', menus: [{ menu: 'window', group: '1_panes', order: 11, mnemonic: 'b' }, { menu: 'output.tools', group: '1_layout', order: 1, mnemonic: 'b' }]
  },
  // Moving through the Tabs layout without the mouse, from the grid or the editor: the next or previous result or
  // comparison tab (a result's tab shows the view it last showed), the selected result's other view (Table and Pivot), and
  // the overflow picker that lists every view. Ctrl+Alt+Page Down and Up, as Ctrl+Page Down and Up step through queries;
  // with Shift for views, except where text has the focus (Monaco's column selection there).
  // Browser tab keys for results while the focus is in the Results pane or its picker and the query has two or more results
  // (Ctrl+Page Down and Up, Ctrl+1 to Ctrl+9, the last for the last result), and for queries otherwise (document.*), so
  // Messages and the plan keep the query keys; Ctrl+Alt+Page Down and Up step results from anywhere.
  // They act on both layouts: Stacked scrolls the result into view.
  'output.nextResult': {
    title: 'Next Result', category: 'Query', keywords: ['tab', 'result', 'next', 'switch', 'group', 'comparison', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with more than one result to step through.',
    keybindings: [{ key: 'ctrl+alt+pagedown', allowRepeat: true }, { win: 'ctrl+pagedown', linux: 'ctrl+pagedown', when: 'resultsFocus && multipleResults', allowRepeat: true }]
  },
  'output.previousResult': {
    title: 'Previous Result', category: 'Query', keywords: ['tab', 'result', 'previous', 'switch', 'group', 'comparison', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with more than one result to step through.',
    keybindings: [{ key: 'ctrl+alt+pageup', allowRepeat: true }, { win: 'ctrl+pageup', linux: 'ctrl+pageup', when: 'resultsFocus && multipleResults', allowRepeat: true }]
  },
  'output.goToResult1': {
    title: 'Go to Result 1', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'grid'], precondition: 'hasResults', providers: both,
    unavailableHint: 'Run a query with a result first.', keybindings: [{ key: 'mod+1', when: 'resultsFocus && multipleResults' }]
  },
  'output.goToResult2': {
    title: 'Go to Result 2', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with 2 results first.', keybindings: [{ key: 'mod+2', when: 'resultsFocus && multipleResults' }]
  },
  'output.goToResult3': {
    title: 'Go to Result 3', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with 3 results first.', keybindings: [{ key: 'mod+3', when: 'resultsFocus && multipleResults' }]
  },
  'output.goToResult4': {
    title: 'Go to Result 4', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with 4 results first.', keybindings: [{ key: 'mod+4', when: 'resultsFocus && multipleResults' }]
  },
  'output.goToResult5': {
    title: 'Go to Result 5', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with 5 results first.', keybindings: [{ key: 'mod+5', when: 'resultsFocus && multipleResults' }]
  },
  'output.goToResult6': {
    title: 'Go to Result 6', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with 6 results first.', keybindings: [{ key: 'mod+6', when: 'resultsFocus && multipleResults' }]
  },
  'output.goToResult7': {
    title: 'Go to Result 7', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with 7 results first.', keybindings: [{ key: 'mod+7', when: 'resultsFocus && multipleResults' }]
  },
  'output.goToResult8': {
    title: 'Go to Result 8', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'grid'], precondition: 'hasResultSets', providers: both,
    unavailableHint: 'Run a query with 8 results first.', keybindings: [{ key: 'mod+8', when: 'resultsFocus && multipleResults' }]
  },
  'output.goToLastResult': {
    title: 'Go to Last Result', category: 'Query', keywords: ['tab', 'result', 'jump', 'switch', 'end', 'grid'], precondition: 'hasResults', providers: both,
    unavailableHint: 'Run a query with results first.', keybindings: [{ key: 'mod+9', when: 'resultsFocus && multipleResults' }]
  },
  'output.nextResultView': {
    title: 'Next Result View', category: 'Query', keywords: ['tab', 'view', 'pivot', 'table', 'next', 'switch', 'grid'], precondition: 'resultsTabs && hasResultSets', providers: both,
    unavailableHint: 'Show results as tabs and build a Pivot of the result first.', keybindings: [{ key: 'ctrl+alt+shift+pagedown', when: '!textInputFocus', allowRepeat: true }]
  },
  'output.previousResultView': {
    title: 'Previous Result View', category: 'Query', keywords: ['tab', 'view', 'pivot', 'table', 'previous', 'switch', 'grid'], precondition: 'resultsTabs && hasResultSets', providers: both,
    unavailableHint: 'Show results as tabs and build a Pivot of the result first.', keybindings: [{ key: 'ctrl+alt+shift+pageup', when: '!textInputFocus', allowRepeat: true }]
  },
  'output.goToResult': {
    title: 'Go to Result…', category: 'Query', icon: 'search', keywords: ['tab', 'result', 'overflow', 'picker', 'list', 'find', 'pivot', 'comparison', 'jump'], precondition: 'resultsTabs && hasResults', providers: both,
    unavailableHint: 'Show results as tabs, with results to go to.', keybindings: [{ key: 'mod+shift+o' }], menus: [{ menu: 'window', group: '1_panes', order: 12, mnemonic: 'g' }, { menu: 'output.tools', group: '1_layout', order: 2, mnemonic: 'g' }]
  },
  'output.toggleRowSize': {
    precondition: 'activeDocumentIsQuery', unavailableHint: openFirst,
    title: 'Row Size', category: 'Query', icon: 'list-flat', keywords: ['show', 'results', 'row', 'size', 'bytes', 'datalength', 'bar', 'grid'], providers: both,
    toggled: 'resultsRowSize', menus: [{ menu: 'output.viewMenu', group: '2_show', order: 3, mnemonic: 'z', when: "outputView == 'grid' && !outputGridBare && !outputGridHeader" }, { menu: 'output.tools', group: '3_show', order: 6, mnemonic: 'z' }]
  },
  // Exports every in-memory result set of the query run as worksheets in a single native Excel (.xlsx) workbook.
  'output.exportAllExcel': {
    title: 'Export All Results to Excel…', category: 'Query', icon: 'export', keywords: ['export', 'excel', 'xlsx', 'workbook', 'sheets', 'save', 'all', 'results', 'spreadsheet'], providers: both, methods: ['results.export'],
    menus: [{ menu: 'output.context', group: '3_save', order: 2, when: "outputView == 'grid' && !outputGridBare && !outputGridHeader" }, { menu: 'output.tools', group: '6_export', order: 1 }]
  },
  // A click or Enter on an XML, JSON or plan cell opens its whole value, formatted, in a new tab (the grid runs it).
  'output.openValue': { title: 'Open Value in New Tab', category: 'Query', icon: 'go-to-file', palette: false, providers: both },
  // A panel's menu, from its tab or its ⋯ button: the panel comes from the menu's target, so these have no keys and are
  // not in the palette. The Dock and Tab with items replace the panel header's old "Move…" list.
  'pane.dockLeft': { title: 'Dock Left', category: 'View', palette: false, menus: [{ menu: 'dockTab.context', group: '0_move', order: 1, mnemonic: 'l' }, { menu: 'explorer.tools', group: '2_move', order: 1, mnemonic: 'l' }], providers: both, workspaces: bothWorkspaces },
  'pane.dockRight': { title: 'Dock Right', category: 'View', palette: false, menus: [{ menu: 'dockTab.context', group: '0_move', order: 2, mnemonic: 'r' }, { menu: 'explorer.tools', group: '2_move', order: 2, mnemonic: 'r' }], providers: both, workspaces: bothWorkspaces },
  'pane.dockTop': { title: 'Dock Top', category: 'View', palette: false, menus: [{ menu: 'dockTab.context', group: '0_move', order: 3, mnemonic: 't' }, { menu: 'explorer.tools', group: '2_move', order: 3, mnemonic: 't' }], providers: both, workspaces: bothWorkspaces },
  'pane.dockBottom': { title: 'Dock Bottom', category: 'View', palette: false, menus: [{ menu: 'dockTab.context', group: '0_move', order: 4, mnemonic: 'b' }, { menu: 'explorer.tools', group: '2_move', order: 4, mnemonic: 'b' }], providers: both, workspaces: bothWorkspaces },
  'pane.tabWithExplorer': { title: 'Tab with Object Explorer', category: 'View', palette: false, menus: [{ menu: 'dockTab.context', group: '0_tab', order: 1, mnemonic: 'o', when: "pane != 'explorer'" }], providers: both },
  'pane.tabWithEditor': { title: 'Tab with Query Editor', category: 'View', palette: false, menus: [{ menu: 'dockTab.context', group: '0_tab', order: 2, mnemonic: 'e', when: "pane != 'editor'" }, { menu: 'explorer.tools', group: '3_tab', order: 1, mnemonic: 'e' }], providers: both },
  'pane.tabWithSolutionExplorer': { title: 'Tab with Solution Explorer', category: 'View', palette: false, providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace, menus: [{ menu: 'dockTab.context', group: '0_tab', order: 1, mnemonic: 'o', when: "pane != 'solutionExplorer'" }] },
  'pane.tabWithSsisEditor': { title: 'Tab with SSIS Editor', category: 'View', palette: false, providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace, menus: [{ menu: 'dockTab.context', group: '0_tab', order: 2, mnemonic: 'e', when: "pane != 'editor'" }] },
  'pane.tabWithVariables': { title: 'Tab with Variables', category: 'View', palette: false, providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace, menus: [{ menu: 'dockTab.context', group: '0_tab', order: 3, mnemonic: 'v', when: "pane != 'variables'" }] },
  'pane.tabWithSearch': { title: 'Tab with Find in Solution', category: 'View', palette: false, providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace, menus: [{ menu: 'dockTab.context', group: '0_tab', order: 4, mnemonic: 'f', when: "pane != 'search'" }] },
  'pane.tabWithProperties': { title: 'Tab with Properties', category: 'View', palette: false, providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace, menus: [{ menu: 'dockTab.context', group: '0_tab', order: 5, mnemonic: 'p', when: "pane != 'properties'" }] },
  'pane.tabWithColumnLineage': { title: 'Tab with Column Lineage', category: 'View', palette: false, providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace, menus: [{ menu: 'dockTab.context', group: '0_tab', order: 6, mnemonic: 'g', when: "pane != 'columnLineage'" }] },
  // A panel in an OS window of its own, as VS Code's Move Editor into New Window (docs/popout-windows.md). The query
  // editor stays in the main window. Dragging a panel's tab out of the window does the same; dragging the popout's tab
  // onto the main window, or closing the popout, docks it back.
  'pane.moveToNewWindow': { title: 'Move into New Window', category: 'View', icon: 'window', palette: false, menus: [{ menu: 'dockTab.context', group: '1_dock', order: 3, mnemonic: 'w', when: "pane != 'editor' && !panePopout" }, { menu: 'explorer.tools', group: '4_dock', order: 3, mnemonic: 'w', when: '!explorerToolsPopout' }], providers: both, workspaces: bothWorkspaces },
  'pane.moveToMainWindow': { title: 'Move Back into Main Window', category: 'View', icon: 'window-return', palette: false, menus: [{ menu: 'dockTab.context', group: '1_dock', order: 4, mnemonic: 'a', when: 'panePopout' }, { menu: 'explorer.tools', group: '4_dock', order: 4, mnemonic: 'w', when: 'explorerToolsPopout' }], providers: both, workspaces: bothWorkspaces },
  'pane.close': { title: 'Close', category: 'View', icon: 'close', palette: false, menus: [{ menu: 'dockTab.context', group: '2_close', order: 1, mnemonic: 'c', when: "pane != 'editor'" }, { menu: 'explorer.tools', group: '5_close', order: 1, mnemonic: 'c' }], providers: both, workspaces: bothWorkspaces },
  // Closing the editor's panel puts away every open document, so it says so: Close on a document's own tab closes one.
  'pane.closeEditor': { title: 'Close Query Editor Panel', category: 'View', icon: 'close', palette: false, menus: [{ menu: 'dockTab.context', group: '2_close', order: 1, mnemonic: 'c', when: "pane == 'editor'" }], providers: both },
  'pane.closeSsisEditor': { title: 'Close SSIS Editor Panel', category: 'View', icon: 'close', palette: false, providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace, menus: [{ menu: 'dockTab.context', group: '2_close', order: 1, mnemonic: 'c', when: "pane == 'editor'" }] },
  // A panel alone in its dock group hides its tab, as VS Code's single views do; this shows those tabs again for dragging.
  'window.togglePanelTabs': {
    title: 'Toggle Panel Tabs', category: 'View', icon: 'layout', keywords: ['panel', 'tab', 'header', 'dock', 'drag'], toggled: 'panelTabsVisible', providers: both, workspaces: bothWorkspaces,
    menus: [{ menu: 'window', group: '1_panes', order: 9, title: 'Panel Tabs', mnemonic: 't' }, { menu: 'dockTab.context', group: '3_tabs', order: 1, title: 'Show Panel Tabs', mnemonic: 's' }, { menu: 'explorer.tools', group: '6_tabs', order: 1, title: 'Show Panel Tabs', mnemonic: 's' }]
  },
  // SSIS Studio outer dock panes (Window menu & Command Palette).
  'ssisWindow.solutionExplorer': {
    title: 'Show Solution Explorer', category: 'View', icon: 'list-tree', keywords: ['ssis', 'solution', 'explorer', 'tree'], toggled: 'ssisSolutionExplorerVisible', providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    menus: [{ menu: 'window', group: '1_panes', order: 1, title: 'Solution Explorer', mnemonic: 'o' }]
  },
  'ssisWindow.variables': {
    title: 'Show Variables', category: 'View', icon: 'ssis-expression', keywords: ['ssis', 'variables', 'package'], toggled: 'ssisVariablesVisible', providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    menus: [{ menu: 'window', group: '1_panes', order: 2, title: 'Variables', mnemonic: 'v' }]
  },
  'ssisWindow.search': {
    title: 'Show Find in Solution', category: 'View', icon: 'search', keywords: ['ssis', 'search', 'find', 'references'], toggled: 'ssisSearchVisible', providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    menus: [{ menu: 'window', group: '1_panes', order: 3, title: 'Find in Solution', mnemonic: 'f' }]
  },
  'ssisWindow.properties': {
    title: 'Show Properties', category: 'View', icon: 'list-flat', keywords: ['ssis', 'properties', 'inspector', 'attributes', 'expressions'], toggled: 'ssisPropertiesVisible', providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    keybindings: [{ key: 'f4' }, { key: 'alt+enter', when: '!editorFocus && !textInputFocus' }],
    menus: [{ menu: 'window', group: '1_panes', order: 4, title: 'Properties', mnemonic: 'e' }]
  },
  'ssisWindow.columnLineage': {
    title: 'Show Column Lineage', category: 'View', icon: 'type-hierarchy', keywords: ['ssis', 'column', 'lineage', 'dataflow', 'trace', 'diagnostics'], toggled: 'ssisColumnLineageVisible', providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    menus: [{ menu: 'window', group: '1_panes', order: 5, title: 'Column Lineage', mnemonic: 'c' }]
  },
  // The header's search box: open queries, commands, and the servers' objects (Search Objects' search). SSMS 22's search box
  // (the Visual Studio shell's) is Ctrl+Q; Linux and macOS keep that key for quitting.
  'workbench.search': {
    title: 'Search…', category: 'View', icon: 'search', keywords: ['find', 'objects', 'tables', 'goto', 'launch'], providers: both, workspaces: bothWorkspaces,
    keybindings: [{ win: 'ctrl+q' }], menus: [{ menu: 'view', group: '0_palette', order: 3, mnemonic: 'a' }]
  },
  // Search Objects: a tab that searches a server's object index (names and module definitions), loaded in the tree or not.
  'explorer.searchObjects': {
    providerContext: 'own', providers: both,
    title: 'Search Objects…', category: 'Object Explorer', icon: 'search', keywords: ['find', 'objects', 'definitions', 'text', 'procedures', 'index', 'regex', 'grep'], methods: ['explorer.search'],
    precondition: 'hasConnection', unavailableHint: noServer,
    menus: [
      { menu: 'view', group: '0_palette', order: 4, mnemonic: 'j' },
      { menu: 'explorer.context', group: '1_query', order: 6, mnemonic: 'h', when: "(((explorerNode == 'server' && !explorerMultiSelected) || explorerNode == 'bqProject' || explorerNode == 'bqDataset') && !explorerServerLost) || explorerNode == 'database'" }
    ]
  },
  // Local Query Execution History: opt-in encrypted per-entry history tab (docs/query-history.md).
  'view.queryHistory': {
    title: 'Query History', category: 'View', icon: 'history', keywords: ['history', 'queries', 'executed', 'recent', 'log', 'audit'], providers: both,
    keybindings: [{ win: 'alt+shift+h', linux: 'alt+shift+h', mac: 'ctrl+shift+h' }],
    menus: [{ menu: 'view', group: '0_palette', order: 5, mnemonic: 'q' }]
  },
  'explorer.rebuildIndex': {
    providerContext: 'own', providers: both,
    title: 'Rebuild Search Index', category: 'Object Explorer', icon: 'refresh', keywords: ['search', 'objects', 'index', 'refresh'],
    precondition: 'hasConnection', unavailableHint: noServer
  },
  'explorer.stopIndexing': { providers: both, title: 'Stop Indexing', category: 'Object Explorer', icon: 'debug-stop', keywords: ['search', 'index', 'cancel'] },
  // Deletes every file of the saved index (docs/object-search.md, Saved index): main sends the backend's clear itself.
  'explorer.clearSavedIndexes': {
    providers: both, title: 'Clear Saved Search Indexes', category: 'Object Explorer', icon: 'trash', keywords: ['search', 'index', 'saved', 'disk', 'cache', 'delete', 'remove'],
    methods: ['explorer.indexStore.clear']
  },
  // A Search Objects result's menu (search.hit.context) and keys. They act on the result the menu was opened for, else the
  // selected result of the list that has focus; the palette offers none of them, since it has no result to act on.
  'search.revealHit': {
    providers: both, title: 'Reveal in Object Explorer', category: 'Object Explorer', icon: 'list-tree', palette: false, precondition: 'hasConnection', unavailableHint: 'Select a search result.',
    menus: [{ menu: 'search.hit.context', group: '0_reveal', order: 1, mnemonic: 'r' }]
  },
  // Ctrl+C (and Edit › Copy) on a focused result runs it from SearchPanel's list, as the results grid's does; the rule only labels the key.
  'search.copyName': {
    providerContext: 'own', providers: both,
    title: 'Copy Name', category: 'Object Explorer', icon: 'copy', palette: false, precondition: 'hasConnection', unavailableHint: 'Select a search result.',
    keybindings: [{ key: 'mod+c', when: 'searchHitsFocus', native: true }], menus: [{ menu: 'search.copy', group: '1_names', order: 1, title: 'Name', mnemonic: 'n' }]
  },
  'search.copySchemaName': {
    providerContext: 'own',
    title: 'Copy Schema-Qualified Name', category: 'Object Explorer', palette: false, precondition: 'hasConnection', unavailableHint: 'Select a search result in a schema.',
    menus: [{ menu: 'search.copy', group: '1_names', order: 2, title: 'Schema-Qualified Name', mnemonic: 's', when: 'searchHitSchema' }]
  },
  'search.copyQualifiedName': {
    providerContext: 'own', providers: both,
    title: 'Copy Fully Qualified Name', category: 'Object Explorer', palette: false, precondition: 'hasConnection', unavailableHint: 'Select a search result in a schema.',
    keybindings: [{ key: 'mod+shift+c', when: 'searchHitsFocus' }], menus: [{ menu: 'search.copy', group: '1_names', order: 3, title: 'Fully Qualified Name', mnemonic: 'f', when: 'searchHitQualified' }]
  },
  'search.copyBracketedName': {
    providerContext: 'own',
    title: 'Copy Bracketed Name', category: 'Object Explorer', palette: false, precondition: 'hasConnection', unavailableHint: 'Select a search result.',
    menus: [{ menu: 'search.copy', group: '2_brackets', order: 1, title: 'Bracketed Name', mnemonic: 'b', when: 'searchHitBracketed' }]
  },
  // Peek's Properties pane (peek.properties.context): the facts whose text is selected, else all of them, as Name<TAB>Value lines.
  'peek.copyProperties': {
    title: 'Copy Properties', category: 'Object Explorer', icon: 'copy', palette: false,
    menus: [{ menu: 'peek.properties.context', group: '1_copy', order: 1, title: 'Copy', mnemonic: 'c' }]
  },
  // The execution plan's operator outline (plan.outline.context): the selected operator as one tab-separated line.
  'plan.copyOperator': {
    providerContext: 'own',
    title: 'Copy Operator', category: 'Query', icon: 'copy', palette: false,
    keybindings: [{ key: 'mod+c', when: 'planOutlineFocus', native: true }], menus: [{ menu: 'plan.outline.context', group: '1_copy', order: 1, title: 'Copy', mnemonic: 'c' }]
  },
  // The execution plan's Properties pane (plan.properties.context): the facts whose text is selected, else the one
  // right-clicked, else all of them, as Name<TAB>Value lines (Copy) or their values alone (Copy Value).
  'plan.copyProperties': {
    providerContext: 'own',
    title: 'Copy Plan Properties', category: 'Query', icon: 'copy', palette: false,
    menus: [{ menu: 'plan.properties.context', group: '1_copy', order: 1, title: 'Copy', mnemonic: 'c' }]
  },
  'plan.copyPropertyValues': {
    providerContext: 'own',
    title: 'Copy Plan Property Values', category: 'Query', palette: false,
    menus: [{ menu: 'plan.properties.context', group: '1_copy', order: 2, title: 'Copy Value', mnemonic: 'v' }]
  },
  // SSIS Studio Solution Explorer & local workspace commands (docs/ssis-studio.md).
  'ssisStudio.openSolution': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open SSIS Solution / Project…', category: 'Integration Services', icon: 'ssis-solution',
    keywords: ['ssis', 'solution', 'project', 'sln', 'slnx', 'dtproj', 'open'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.',
    menus: [{ menu: 'file', group: '1_ssis', order: 1, title: 'Open SSIS Solution / Project…', mnemonic: 'i' }]
  },
  'ssisStudio.newProject': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'New SSIS Project…', category: 'Integration Services', icon: 'add',
    keywords: ['ssis', 'new', 'project', 'dtproj', 'solution', 'create'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.',
    menus: [
      { menu: 'file', group: '1_ssis', order: 2, mnemonic: 'j' },
      { menu: 'ssisExplorer.context', group: '0_solution', order: 3, title: 'Add New SSIS Project…', mnemonic: 'a', when: "ssisNodeKind == 'solution'" }
    ]
  },
  'ssisStudio.openStandalone': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open Standalone .dtsx Package…', category: 'Integration Services', icon: 'file-code',
    keywords: ['ssis', 'dtsx', 'package', 'standalone', 'open'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.',
    menus: [{ menu: 'file', group: '1_ssis', order: 3, mnemonic: 'k' }]
  },
  'ssisStudio.openOverview': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open Solution Overview', category: 'Integration Services', icon: 'ssis-solution',
    keywords: ['ssis', 'overview', 'solution', 'summary', 'home'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '0_solution', order: 1, title: 'Open Overview', mnemonic: 'o', when: "ssisNodeKind == 'solution'" }]
  },
  'ssisStudio.openFavoriteItem': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open Favorite SSIS Solution', category: 'Integration Services', icon: 'ssis-solution', palette: false,
    precondition: 'ssisStudioEnabled',
    menus: [{ menu: 'ssisExplorer.context', group: '0_solution', order: 2, title: 'Open Solution', mnemonic: 'o', when: "ssisNodeKind == 'favorite'" }]
  },
  'ssisStudio.setSolutionAppearance': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Set Solution Color and Alias…', category: 'Integration Services', icon: 'symbol-color',
    keywords: ['ssis', 'solution', 'color', 'alias', 'label', 'appearance', 'tab', 'accent', 'theme'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.',
    menus: [{ menu: 'ssisExplorer.context', group: '0_solution', order: 4, title: 'Set Color and Alias…', mnemonic: 'l', when: "ssisNodeKind == 'solution' || ssisNodeKind == 'favorite'" }]
  },
  'ssisStudio.addSolutionFavorite': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Add Solution to Favorites', category: 'Integration Services', icon: 'star-empty', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '0_solution', order: 5, title: 'Add to Favorites', mnemonic: 'f', when: "ssisNodeKind == 'solution' && !ssisSolutionFavorite" }]
  },
  'ssisStudio.removeSolutionFavorite': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Remove Solution from Favorites', category: 'Integration Services', icon: 'star-full', palette: false,
    precondition: 'ssisStudioEnabled',
    menus: [{ menu: 'ssisExplorer.context', group: '0_solution', order: 6, title: 'Remove from Favorites', mnemonic: 'f', when: "(ssisNodeKind == 'solution' || ssisNodeKind == 'favorite') && ssisSolutionFavorite" }]
  },
  'ssisStudio.openFavoriteSolution': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open Favorite Solution…', category: 'Integration Services', icon: 'star-full',
    keywords: ['ssis', 'favorite', 'solution', 'open', 'quick', 'pinned', 'star'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.'
  },
  'ssisStudio.buildDeploy': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Build and Deploy to SSISDB…', category: 'Integration Services', icon: 'ssis-deploy',
    keywords: ['ssis', 'build', 'deploy', 'ispac', 'ssisdb', 'catalog'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '3_deploy', order: 1, title: 'Build and Deploy…', mnemonic: 'd', when: "ssisNodeKind == 'solution' || (ssisNodeKind == 'project' && ssisProjectState == 'loaded')" }]
  },
  'ssisStudio.closeSolution': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Close SSIS Solution', category: 'Integration Services', icon: 'close',
    keywords: ['ssis', 'close', 'solution', 'project'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'No SSIS solution or project is open.',
    menus: [
      { menu: 'file', group: '1_ssis', order: 4, mnemonic: 'u' },
      { menu: 'ssisExplorer.context', group: '9_close', order: 1, title: 'Close Solution', mnemonic: 'c', when: "ssisNodeKind == 'solution'" }
    ]
  },
  'ssisStudio.manageVault': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Manage Saved SSIS Passwords…', category: 'Integration Services', icon: 'key',
    keywords: ['ssis', 'vault', 'password', 'secret', 'keyring', 'credentials'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.',
    menus: [
      { menu: 'tools', group: '3_ssis', order: 1, title: 'SSIS Saved Passwords…', mnemonic: 'v' },
      { menu: 'ssisExplorer.context', group: '5_security', order: 2, title: 'Manage Saved Passwords…', mnemonic: 'm', when: "ssisNodeKind == 'solution' || ssisNodeKind == 'project'" }
    ]
  },
  'ssisStudio.manageRemoteHosts': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Remote Execution Hosts…', category: 'Integration Services', icon: 'remote',
    keywords: ['ssis', 'remote', 'host', 'mtls', 'ssh', 'tunnel', 'pair', 'windows', 'execution'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.',
    menus: [
      { menu: 'tools', group: '3_ssis', order: 2, title: 'SSIS Remote Execution Hosts…', mnemonic: 'r' },
      { menu: 'ssisExplorer.context', group: '5_security', order: 3, title: 'Remote Execution Hosts…', mnemonic: 'e', when: "ssisNodeKind == 'solution' || ssisNodeKind == 'project'" }
    ]
  },
  'ssisStudio.loadProject': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Load SSIS Project', category: 'Integration Services', icon: 'refresh', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '1_project', order: 1, title: 'Load Project', mnemonic: 'l', when: "ssisNodeKind == 'project' && ssisProjectState == 'unloaded'" }]
  },
  'ssisStudio.unloadProject': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Unload SSIS Project', category: 'Integration Services', icon: 'circle-slash', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '1_project', order: 2, title: 'Unload Project', mnemonic: 'u', when: "ssisNodeKind == 'project' && ssisProjectState != 'unloaded'" }]
  },
  'ssisStudio.unlockProject': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Unlock Encrypted SSIS Project…', category: 'Integration Services', icon: 'unlock', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '1_project', order: 3, title: 'Unlock Project…', mnemonic: 'k', when: "ssisNodeKind == 'project' && ssisProjectState == 'locked'" }]
  },
  'ssisStudio.setStartupProject': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Set as Startup Project', category: 'Integration Services', icon: 'target', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '2_startup', order: 1, title: 'Set as Startup Project', mnemonic: 's', when: "ssisNodeKind == 'project' && !ssisProjectStartup && ssisProjectState != 'unloaded'" }]
  },
  'ssisStudio.trustFolder': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Trust SSIS Workspace Folder', category: 'Integration Services', icon: 'workspace-trusted', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '5_security', order: 1, title: 'Trust Folder', mnemonic: 't', when: "(ssisNodeKind == 'solution' || ssisNodeKind == 'project') && !ssisProjectTrusted" }]
  },
  'ssisStudio.revokeTrust': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Revoke SSIS Workspace Trust', category: 'Integration Services', icon: 'lock', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '5_security', order: 1, title: 'Revoke Folder Trust', mnemonic: 'r', when: "(ssisNodeKind == 'solution' || ssisNodeKind == 'project') && ssisProjectTrusted" }]
  },
  'ssisStudio.newPackage': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'New SSIS Package…', category: 'Integration Services', icon: 'add',
    keywords: ['ssis', 'new', 'create', 'package', 'dtsx'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open and load an SSIS project first.',
    menus: [{ menu: 'ssisExplorer.context', group: '1_packages', order: 1, title: 'New SSIS Package…', mnemonic: 'n', when: "ssisNodeKind == 'folder' && ssisFolderKind == 'packages'" }]
  },
  'ssisStudio.addExistingPackage': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Add Existing SSIS Package…', category: 'Integration Services', icon: 'folder-opened',
    keywords: ['ssis', 'add', 'existing', 'import', 'package', 'dtsx'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open and load an SSIS project first.',
    menus: [{ menu: 'ssisExplorer.context', group: '1_packages', order: 2, title: 'Add Existing Package…', mnemonic: 'a', when: "ssisNodeKind == 'folder' && ssisFolderKind == 'packages'" }]
  },
  'ssisStudio.importSsisdb': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Import from SSISDB / .ispac…', category: 'Integration Services', icon: 'ssis-import',
    keywords: ['ssis', 'import', 'ssisdb', 'ispac', 'catalog', 'project'],
    precondition: 'ssisStudioEnabled', unavailableHint: 'Enable SSIS Studio in Tools › Options first.',
    menus: [{ menu: 'ssisExplorer.context', group: '1_packages', order: 3, title: 'Import from SSISDB / .ispac…', mnemonic: 'i', when: "ssisNodeKind == 'folder' && ssisFolderKind == 'packages'" }]
  },
  'ssisStudio.refreshProject': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Refresh SSIS Project', category: 'Integration Services', icon: 'refresh', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open an SSIS project first.',
    menus: [{ menu: 'ssisExplorer.context', group: '2_refresh', order: 1, title: 'Refresh', mnemonic: 'r', when: "ssisNodeKind == 'folder' && (ssisFolderKind == 'packages' || ssisFolderKind == 'connections')" }]
  },
  'ssisStudio.expandFolder': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Expand Explorer Folder', category: 'Integration Services', icon: 'chevron-down', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '8_tree', order: 1, title: 'Expand', mnemonic: 'e', when: "ssisNodeKind == 'folder' && !ssisFolderExpanded" }]
  },
  'ssisStudio.collapseFolder': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Collapse Explorer Folder', category: 'Integration Services', icon: 'chevron-right', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '8_tree', order: 1, title: 'Collapse', mnemonic: 'c', when: "ssisNodeKind == 'folder' && ssisFolderExpanded" }]
  },
  'ssisStudio.newConnectionManager': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'New SSIS Connection Manager…', category: 'Integration Services', icon: 'add',
    keywords: ['ssis', 'new', 'connection', 'manager', 'conmgr'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Open and load an SSIS project first.',
    menus: [{ menu: 'ssisExplorer.context', group: '1_connections', order: 1, title: 'New Connection Manager…', mnemonic: 'n', when: "ssisNodeKind == 'folder' && ssisFolderKind == 'connections'" }]
  },
  'ssisStudio.openConnectionManagers': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open Connection Managers Tab', category: 'Integration Services', icon: 'plug', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '1_connections', order: 2, title: 'Open Connection Managers Tab', mnemonic: 'o', when: "ssisNodeKind == 'folder' && ssisFolderKind == 'connections'" }]
  },
  'ssisStudio.openPackage': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open SSIS Package', category: 'Integration Services', icon: 'ssis-package', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '1_package', order: 1, title: 'Open', mnemonic: 'o', when: "ssisNodeKind == 'package'" }]
  },
  'ssisStudio.openPackageVariables': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open SSIS Package Variables', category: 'Integration Services', icon: 'ssis-expression', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '1_package', order: 2, title: 'Variables', mnemonic: 'v', when: "ssisNodeKind == 'package'" }]
  },
  'ssisStudio.stopPackage': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Stop SSIS Package', category: 'Integration Services', icon: 'debug-stop', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '1_package', order: 3, title: 'Stop', mnemonic: 's', when: "ssisNodeKind == 'package' && ssisPackageHasRun" }]
  },
  'ssisStudio.renamePackage': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Rename SSIS Package…', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '2_edit', order: 1, title: 'Rename…', mnemonic: 'r', when: "ssisNodeKind == 'package' && ssisPackageHasProject" }]
  },
  'ssisStudio.duplicatePackage': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Duplicate SSIS Package', category: 'Integration Services', icon: 'copy', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '2_edit', order: 2, title: 'Duplicate', mnemonic: 'u', when: "ssisNodeKind == 'package' && ssisPackageHasProject" }]
  },
  'ssisStudio.deletePackage': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Delete SSIS Package…', category: 'Integration Services', icon: 'trash', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '2_edit', order: 3, title: 'Delete…', mnemonic: 'd', when: "ssisNodeKind == 'package' && ssisPackageHasProject" }]
  },
  'ssisStudio.setEntryPointPackage': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Set Package as Entry Point', category: 'Integration Services', icon: 'target', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '3_entry', order: 1, title: 'Set as Entry Point', mnemonic: 'e', when: "ssisNodeKind == 'package' && ssisPackageHasProject && !ssisPackageEntryPoint" }]
  },
  'ssisStudio.editConnectionManager': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Edit Connection Manager…', category: 'Integration Services', icon: 'edit', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '1_connection', order: 1, title: 'Edit…', mnemonic: 'e', when: "ssisNodeKind == 'connection'" }]
  },
  'ssisStudio.testConnectionManager': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Test Connection Manager', category: 'Integration Services', icon: 'pass', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '1_connection', order: 2, title: 'Test Connection', mnemonic: 't', when: "ssisNodeKind == 'connection'" }]
  },
  'ssisStudio.openConnectionInSqlWorkbench': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open Connection in SQL Workbench', category: 'Integration Services', icon: 'database', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '2_bridge', order: 1, title: 'Open in SQL Workbench', mnemonic: 'w', when: "ssisNodeKind == 'connection'" }]
  },
  'ssisStudio.deleteConnectionManager': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Delete Connection Manager…', category: 'Integration Services', icon: 'trash', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '9_delete', order: 1, title: 'Delete…', mnemonic: 'd', when: "ssisNodeKind == 'connection'" }]
  },
  'ssisStudio.openScript': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open SSIS Script', category: 'Integration Services', icon: 'ssis-script', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: 'Load a project of this solution first.',
    menus: [{ menu: 'ssisExplorer.context', group: '1_script', order: 1, title: 'Open', mnemonic: 'o', when: "ssisNodeKind == 'script'" }]
  },
  'ssisStudio.insertBlueprint': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Insert Blueprint into the Open Package…', category: 'Integration Services', icon: 'insert', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen', unavailableHint: "Open a package's Control Flow or Data Flow first.",
    menus: [{ menu: 'ssisExplorer.context', group: '1_blueprint', order: 1, title: 'Insert…', mnemonic: 'i', when: "ssisNodeKind == 'blueprint'" }]
  },
  'ssisStudio.deleteBlueprint': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Delete Blueprint…', category: 'Integration Services', icon: 'trash', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '9_delete', order: 1, title: 'Delete…', mnemonic: 'd', when: "ssisNodeKind == 'blueprint'" }]
  },
  'ssisStudio.openProjectParams': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Open Project.params', category: 'Integration Services', icon: 'ssis-parameters', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: '1_params', order: 1, title: 'Open Project.params', mnemonic: 'o', when: "ssisNodeKind == 'param'" }]
  },
  'ssisStudio.openProperties': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Properties', category: 'Integration Services', icon: 'list-flat', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisExplorer.context', group: 'z_properties', order: 1, title: 'Properties', mnemonic: 'p', when: "ssisNodeKind == 'project' || ssisNodeKind == 'package' || ssisNodeKind == 'connection'" }]
  },
  // SSIS Studio Control Flow, Data Flow & Event Handlers Canvas commands (docs/ssis-studio.md).
  'ssisCanvas.undo': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Undo Canvas Change', category: 'Integration Services', icon: 'discard',
    keywords: ['ssis', 'canvas', 'undo', 'control', 'flow', 'data', 'flow'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    keybindings: [{ key: 'mod+z', when: ssisCanvasKeys }]
  },
  'ssisCanvas.redo': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Redo Canvas Change', category: 'Integration Services', icon: 'redo',
    keywords: ['ssis', 'canvas', 'redo', 'control', 'flow', 'data', 'flow'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    keybindings: [
      { win: 'ctrl+y', linux: 'ctrl+y', mac: 'mod+shift+z', when: ssisCanvasKeys },
      { win: 'ctrl+shift+z', linux: 'ctrl+shift+z', when: ssisCanvasKeys }
    ]
  },
  'ssisCanvas.save': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Save SSIS Package', category: 'Integration Services', icon: 'save',
    keywords: ['ssis', 'package', 'dtsx', 'save'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    keybindings: [{ key: 'mod+s', when: 'ssisCanvasFocus' }]
  },
  'ssisCanvas.delete': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Delete Canvas Selection', category: 'Integration Services', icon: 'trash', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'delete', when: ssisCanvasKeys }, { key: 'backspace', when: ssisCanvasKeys }],
    menus: [{ menu: 'ssisCanvas.context', group: '9_delete', order: 1, title: 'Delete', mnemonic: 'd', when: "ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container' || ssisCanvasTargetKind == 'constraint'" }]
  },
  'ssisCanvas.selectAll': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Select All Canvas Executables', category: 'Integration Services',
    keywords: ['ssis', 'canvas', 'select', 'all'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    keybindings: [{ key: 'mod+a', when: ssisCanvasKeys }],
    menus: [{ menu: 'ssisCanvas.context', group: '2_view', order: 3, title: 'Select All', mnemonic: 'a', when: "ssisCanvasTargetKind == 'canvas'" }]
  },
  'ssisCanvas.zoomFit': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Zoom SSIS Canvas to Fit', category: 'Integration Services', icon: 'screen-full',
    keywords: ['ssis', 'canvas', 'zoom', 'fit'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    keybindings: [{ key: 'mod+shift+0', when: ssisCanvasKeys }],
    menus: [{ menu: 'ssisCanvas.context', group: '2_view', order: 2, title: 'Zoom to Fit', mnemonic: 'z', when: "ssisCanvasTargetKind == 'canvas'" }]
  },
  'ssisCanvas.zoomIn': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Zoom In SSIS Canvas', category: 'Integration Services', icon: 'zoom-in', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'mod+alt+=', when: ssisCanvasKeys }]
  },
  'ssisCanvas.zoomOut': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Zoom Out SSIS Canvas', category: 'Integration Services', icon: 'zoom-out', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'mod+alt+-', when: ssisCanvasKeys }]
  },
  'ssisCanvas.resetZoom': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Reset SSIS Canvas Zoom to 100%', category: 'Integration Services',
    keywords: ['ssis', 'canvas', 'zoom', 'reset', 'actual'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    keybindings: [{ key: 'mod+alt+0', when: ssisCanvasKeys }]
  },
  'ssisCanvas.runPackage': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Execute SSIS Package', category: 'Integration Services', icon: 'play',
    keywords: ['ssis', 'run', 'execute', 'start', 'debug', 'package'],
    precondition: ssisCanvasReady + ' && !ssisActivePackageRunning',
    unavailableHint: 'The active package is already running.',
    keybindings: [{ key: 'f5', when: "activeWorkspace == 'ssis' && !textInputFocus" }]
  },
  'ssisCanvas.stopExecution': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Stop SSIS Package Execution', category: 'Integration Services', icon: 'debug-stop',
    keywords: ['ssis', 'stop', 'cancel', 'abort', 'execution', 'package'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen && ssisActivePackageRunning',
    unavailableHint: 'The active package is not running.',
    keybindings: [{ key: 'shift+f5', when: "activeWorkspace == 'ssis' && !textInputFocus" }]
  },
  'ssisCanvas.nudgeUp': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Nudge Selected Nodes Up', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'up', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.nudgeDown': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Nudge Selected Nodes Down', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'down', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.nudgeLeft': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Nudge Selected Nodes Left', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'left', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.nudgeRight': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Nudge Selected Nodes Right', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'right', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.nudgeUpLarge': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Nudge Selected Nodes Up (Large)', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'shift+up', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.nudgeDownLarge': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Nudge Selected Nodes Down (Large)', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'shift+down', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.nudgeLeftLarge': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Nudge Selected Nodes Left (Large)', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'shift+left', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.nudgeRightLarge': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Nudge Selected Nodes Right (Large)', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'shift+right', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.selectNext': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Select Next Task or Component', category: 'Integration Services',
    keywords: ['ssis', 'canvas', 'select', 'next', 'task', 'component'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    keybindings: [{ key: 'alt+down', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.selectPrevious': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Select Previous Task or Component', category: 'Integration Services',
    keywords: ['ssis', 'canvas', 'select', 'previous', 'task', 'component'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    keybindings: [{ key: 'alt+up', when: ssisCanvasSurfaceKeys, allowRepeat: true }]
  },
  'ssisCanvas.rename': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Rename SSIS Executable', category: 'Integration Services', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'f2', when: ssisCanvasKeys }],
    menus: [{ menu: 'ssisCanvas.context', group: '1_edit', order: 1, title: 'Rename', mnemonic: 'r', when: "(ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container') && !ssisCanvasMultiSelected" }]
  },
  'ssisCanvas.disable': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Disable SSIS Executable', category: 'Integration Services', icon: 'circle-slash', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '1_edit', order: 2, title: 'Disable', mnemonic: 'b', when: "(ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container' || ssisCanvasTargetKind == 'constraint') && !ssisCanvasNodeDisabled && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.enable': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Enable SSIS Executable', category: 'Integration Services', icon: 'play', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '1_edit', order: 3, title: 'Enable', mnemonic: 'e', when: "(ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container' || ssisCanvasTargetKind == 'constraint') && ssisCanvasNodeDisabled && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.collapseContainer': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Collapse SSIS Container', category: 'Integration Services', icon: 'collapse-all', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '1_edit', order: 4, title: 'Collapse Container', mnemonic: 'c', when: "ssisCanvasTargetKind == 'container' && !ssisCanvasContainerCollapsed && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.expandContainer': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Expand SSIS Container', category: 'Integration Services', icon: 'chevron-down', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '1_edit', order: 5, title: 'Expand Container', mnemonic: 'x', when: "ssisCanvasTargetKind == 'container' && ssisCanvasContainerCollapsed && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.openEventHandlers': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Open Event Handlers', category: 'Integration Services', icon: 'zap', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '3_events', order: 1, title: 'Event Handlers (OnError)…', mnemonic: 'v', when: "(ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container' || ssisCanvasTargetKind == 'canvas') && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.autoLayout': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Auto-Arrange SSIS Canvas', category: 'Integration Services', icon: 'layout',
    keywords: ['ssis', 'canvas', 'arrange', 'align'],
    precondition: ssisCanvasReady,
    unavailableHint: openPackageFirst,
    menus: [{ menu: 'ssisCanvas.context', group: '2_view', order: 1, title: 'Auto-Arrange', mnemonic: 'r', when: "ssisCanvasTargetKind == 'canvas'" }]
  },
  'ssisCanvas.constraintSuccess': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Set Constraint to Success', category: 'Integration Services', icon: 'pass', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    toggled: "ssisCanvasConstraintValue == 'Success'",
    menus: [{ menu: 'ssisCanvas.context', group: '1_constraint', order: 1, title: 'Success', mnemonic: 's', when: "ssisCanvasTargetKind == 'constraint' && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.constraintFailure': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Set Constraint to Failure', category: 'Integration Services', icon: 'error', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    toggled: "ssisCanvasConstraintValue == 'Failure'",
    menus: [{ menu: 'ssisCanvas.context', group: '1_constraint', order: 2, title: 'Failure', mnemonic: 'f', when: "ssisCanvasTargetKind == 'constraint' && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.constraintCompletion': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Set Constraint to Completion', category: 'Integration Services', icon: 'info', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    toggled: "ssisCanvasConstraintValue == 'Completion'",
    menus: [{ menu: 'ssisCanvas.context', group: '1_constraint', order: 3, title: 'Completion', mnemonic: 'o', when: "ssisCanvasTargetKind == 'constraint' && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.constraintLogicalOr': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Switch Constraint to Logical OR', category: 'Integration Services', icon: 'arrow-swap', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '2_logic', order: 1, title: 'Switch to Logical OR', mnemonic: 'g', when: "ssisCanvasTargetKind == 'constraint' && !ssisCanvasConstraintOr && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.constraintLogicalAnd': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Switch Constraint to Logical AND', category: 'Integration Services', icon: 'arrow-swap', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '2_logic', order: 2, title: 'Switch to Logical AND', mnemonic: 'n', when: "ssisCanvasTargetKind == 'constraint' && ssisCanvasConstraintOr && !ssisCanvasIsDataFlow" }]
  },
  'ssisCanvas.editScript': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Edit Script…', category: 'Integration Services', icon: 'ssis-script',
    keywords: ['ssis', 'script', 'csharp', 'code', 'edit', 'monaco', 'roslyn'],
    precondition: ssisCanvasReady,
    unavailableHint: 'Select a Script Task or Data Flow Script Component to edit its C# script.',
    keybindings: [{ key: 'f7', when: 'ssisCanvasFocus && !textInputFocus' }],
    menus: [{ menu: 'ssisCanvas.context', group: '0_editor', order: 1, title: 'Edit Script…', mnemonic: 's', when: "ssisCanvasTargetKind == 'task' && ssisCanvasTargetIsScript && !ssisCanvasMultiSelected" }]
  },
  'ssisCanvas.edit': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Edit SSIS Item…', category: 'Integration Services', icon: 'edit', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    keybindings: [{ key: 'enter', when: ssisCanvasSurfaceKeys }],
    menus: [{ menu: 'ssisCanvas.context', group: '0_editor', order: 2, title: 'Edit…', mnemonic: 'i', when: "(ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container' || (ssisCanvasTargetKind == 'constraint' && !ssisCanvasIsDataFlow)) && !ssisCanvasMultiSelected" }]
  },
  'ssisCanvas.openWinFormsEditor': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Open Windows SSIS Editor…', category: 'Integration Services', icon: 'ssis-host', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '0_editor', order: 3, title: 'Open Windows SSIS Editor…', mnemonic: 'w', when: "ssisCanvasTargetKind == 'task' && !ssisCanvasMultiSelected" }]
  },
  'ssisCanvas.openProperties': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Properties', category: 'Integration Services', icon: 'list-flat', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: 'z_properties', order: 1, title: 'Properties', mnemonic: 't', when: "ssisCanvasTargetKind == 'canvas' || ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container' || ssisCanvasTargetKind == 'constraint'" }]
  },
  // SSIS Studio Solution-Wide Impact Analysis & Find All References (docs/ssis-studio.md).
  // Zero Ctrl+Q collision: Ctrl+Q stays bound to workbench.search on Windows (which plugs in SSIS search when in SSIS Studio)
  // and window.close on Linux; dedicated SSIS search shortcuts are mod+shift+f and shift+f12 on ssisOnlyWorkspace.
  'ssis.findInSolution': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Find in SSIS Solution…', category: 'Integration Services', icon: 'search',
    keywords: ['ssis', 'search', 'find', 'impact', 'solution', 'sql', 'expression'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    unavailableHint: 'Open an SSIS solution, project, or package to search it.',
    keybindings: [{ key: 'mod+shift+f' }]
  },
  'ssis.findAllReferences': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Find All SSIS References', category: 'Integration Services', icon: 'references',
    keywords: ['ssis', 'references', 'usages', 'impact', 'variable', 'parameter', 'connection'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    unavailableHint: 'Open an SSIS solution, project, or package to find references.',
    keybindings: [{ key: 'shift+f12' }],
    menus: [
      { menu: 'ssisCanvas.context', group: '3_events', order: 2, title: 'Find All References', mnemonic: 'f', when: "(ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container') && !ssisCanvasMultiSelected" },
      { menu: 'ssisExplorer.context', group: '3_refs', order: 1, title: 'Find All References', mnemonic: 'f', when: "ssisNodeKind == 'connection' || (ssisNodeKind == 'script' && ssisProjectState != '')" }
    ]
  },
  // SSIS Studio Solution Library & Cross-Project Blueprints commands (docs/ssis-studio.md).
  'ssisCanvas.saveAsBlueprint': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Save Selection as SSIS Blueprint…', category: 'Integration Services', icon: 'layers',
    keywords: ['ssis', 'blueprint', 'template', 'reuse', 'export', 'library'],
    precondition: ssisCanvasReady,
    unavailableHint: 'Open an SSIS package and select tasks or components to save as a blueprint.',
    menus: [{ menu: 'ssisCanvas.context', group: '4_blueprints', order: 1, title: 'Save as Blueprint…', mnemonic: 'p', when: "ssisCanvasTargetKind == 'task' || ssisCanvasTargetKind == 'container'" }]
  },
  'ssisCanvas.insertBlueprint': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Insert SSIS Blueprint…', category: 'Integration Services', icon: 'insert',
    keywords: ['ssis', 'blueprint', 'insert', 'template', 'library', 'reuse'],
    precondition: ssisCanvasReady,
    unavailableHint: 'Open an SSIS package canvas to insert a blueprint.',
    menus: [{ menu: 'ssisCanvas.context', group: '4_blueprints', order: 2, title: 'Insert Blueprint…', mnemonic: 'u', when: "ssisCanvasTargetKind == 'canvas' || ssisCanvasTargetKind == 'container'" }]
  },
  'ssisCanvas.detachScriptToLocalCopy': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Detach Linked Script to Local Copy', category: 'Integration Services', icon: 'debug-disconnect', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '4_blueprints', order: 3, title: 'Detach to Local Copy', mnemonic: 'l', when: "ssisCanvasTargetKind == 'task' && !ssisCanvasMultiSelected" }]
  },
  'ssisCanvas.linkSharedScript': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Link Shared Script…', category: 'Integration Services', icon: 'link', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '4_blueprints', order: 4, title: 'Link Shared Script…', mnemonic: 'k', when: "ssisCanvasTargetKind == 'task' && ssisCanvasTargetIsScript && !ssisCanvasMultiSelected" }]
  },
  'ssisCanvas.promoteScriptToShared': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Promote to Shared Script…', category: 'Integration Services', icon: 'folder-library', palette: false,
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    menus: [{ menu: 'ssisCanvas.context', group: '4_blueprints', order: 5, title: 'Promote to Shared Script…', mnemonic: 'm', when: "ssisCanvasTargetKind == 'task' && ssisCanvasTargetIsScript && !ssisCanvasMultiSelected" }]
  },
  // SSIS Studio Interactive Live Data Viewers (docs/ssis-studio.md).
  'ssisCanvas.attachDataViewer': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Attach Data Viewer to Path', category: 'Integration Services', icon: 'eye',
    keywords: ['ssis', 'viewer', 'tap', 'inspect', 'rows', 'dataflow', 'path'],
    precondition: ssisCanvasReady,
    unavailableHint: 'Open an SSIS Data Flow and select a path to attach a live Data Viewer.',
    menus: [{ menu: 'ssisCanvas.context', group: '0_editor', order: 4, title: 'Attach Data Viewer', mnemonic: 'v', when: "ssisCanvasTargetKind == 'constraint' && ssisCanvasIsDataFlow" }]
  },
  'ssisDataViewer.find': {
    providerContext: 'own', providers: both, workspaces: ssisOnlyWorkspace,
    title: 'Find in Live Data Viewer', category: 'Integration Services', icon: 'search',
    keywords: ['ssis', 'viewer', 'find', 'search', 'grid', 'rows'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    unavailableHint: 'Focus a live Data Viewer grid to search buffered rows.',
    keybindings: [{ key: 'mod+f', when: 'outputGridFocus' }]
  },
  // SSIS Studio Semantic Git Diff (docs/ssis-studio.md).
  'ssisStudio.compareGitDiff': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: gitDiffTitle + '…', category: 'Integration Services', icon: 'git-compare',
    keywords: ['ssis', 'git', 'diff', 'compare', 'branch', 'pr', 'pull', 'request', 'semantic', 'head'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    unavailableHint: 'Open an SSIS solution, project, or package to run Git Diff.',
    menus: [{ menu: 'ssisExplorer.context', group: '4_diff', order: 1, mnemonic: 'g', when: "ssisNodeKind == 'solution' || ssisNodeKind == 'project' || (ssisNodeKind == 'folder' && ssisFolderKind == 'packages') || ssisNodeKind == 'package' || ssisNodeKind == 'param' || ssisNodeKind == 'script'" }]
  },
  // SSIS Studio Opt-in Blueprint Update Check & Semantic Diff Preview (PR 8D).
  'ssisStudio.checkBlueprintUpdates': {
    providerContext: 'own', providers: both, workspaces: bothWorkspaces,
    title: 'Check for Blueprint Updates…', category: 'Integration Services', icon: 'layers',
    keywords: ['ssis', 'blueprint', 'update', 'reapply', 'diff', 'template', 'version'],
    precondition: 'ssisStudioEnabled && ssisSolutionOpen',
    unavailableHint: 'Open an SSIS solution, project, or package to check for blueprint updates.',
    menus: [{ menu: 'ssisExplorer.context', group: '4_blueprints', order: 1, title: 'Check for Blueprint Updates…', mnemonic: 'b', when: "ssisNodeKind == 'solution' || ssisNodeKind == 'project' || ssisNodeKind == 'package' || ssisNodeKind == 'blueprint' || (ssisNodeKind == 'folder' && ssisFolderKind == 'blueprints')" }]
  }
} as const satisfies Record<string, CommandDescriptor>

export type CommandId = keyof typeof commandCatalog
export const commandIds = Object.keys(commandCatalog) as CommandId[]
export const isCommandId = (value: unknown): value is CommandId => typeof value === 'string' && Object.hasOwn(commandCatalog, value)
/** Widens a catalogue entry so optional fields can be read without narrowing on the literal type. */
export const commandDescriptor = (id: CommandId): CommandDescriptor => commandCatalog[id]
/**
 * Whether the query tab menu has the command, so it can act on a tab other than the shown one: a key pressed on a focused
 * tab passes that tab to these alone. Every other command's keys follow the shown document, as their context keys do.
 */
export const actsOnTab = (id: CommandId): boolean => !!commandDescriptor(id).menus?.some(placement => placement.menu === 'documentTab.context')
export const paletteLabel = (id: CommandId): string => { const command = commandDescriptor(id); return command.category ? `${command.category}: ${command.title}` : command.title }
/** The engines a command works for (`providers`, or SQL Server only). */
export const commandProviders = (id: CommandId): readonly ProviderId[] => providersOf(commandDescriptor(id))
/**
 * The context key a command's `providers` is checked against, per invocation: `explorerSelectionProvider` when it runs on an
 * object (`onObject`: from an Object Explorer node's or a Search Objects result's menu, whose arguments stand the object's
 * engine in), and otherwise the selection's for an Object Explorer command and the active document's for every other, as
 * their handlers act on those; none for a command that finds its own object (`providerContext`).
 */
export const commandProviderKey = (id: CommandId, onObject = false): 'activeDocumentProvider' | 'explorerSelectionProvider' | undefined =>
  onObject ? 'explorerSelectionProvider' : commandDescriptor(id).providerContext === 'own' ? undefined
    : commandDescriptor(id).category === 'Object Explorer' ? 'explorerSelectionProvider' : 'activeDocumentProvider'
/** Whether a command works for the engine its context names ('' — nothing of an engine — allows every command). */
export const commandAllowsProvider = (id: CommandId, keys: { readonly activeDocumentProvider: ProviderContext; readonly explorerSelectionProvider: ProviderContext }, onObject = false): boolean => {
  const key = commandProviderKey(id, onObject)
  return key === undefined || providerAllows(commandProviders(id), keys[key])
}
/** The workspaces whose keybindings may invoke `id` (`workspaces`, or SQL Workbench only). */
export const commandWorkspaces = (id: CommandId): readonly WorkspaceId[] => commandDescriptor(id).workspaces ?? sqlOnlyWorkspace
/** Whether `id`'s keybindings apply while `workspace` is active. */
export const commandAllowsWorkspace = (id: CommandId, workspace: WorkspaceId): boolean => commandWorkspaces(id).includes(workspace)
