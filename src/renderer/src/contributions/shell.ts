import { isCommandId, type CommandId } from '../../../shared/commands/catalog'
import { targetServerName, targetUsesPassword } from '../../../shared/connection-targets'
import type { VariaApi } from '../../../shared/contracts'
import { canPopOut, paneIds, type PaneId } from '../../../shared/layouts'
import { popoutLimits } from '../../../shared/popouts'
import { isSsisPaneId, type SsisPaneId } from '../../../shared/ssis-studio/layouts'
import { focusWindowOf, isElement, pendingFocusedWindow } from '../core/focus'
import { promptHolds } from '../editor/actions'
import { focusOpened } from '../core/focus-opened'
import { modalOpen } from '../core/modal'
import { mainDocument, windows } from '../core/windows'
import type { CommandArgs, Disposable } from '../core/types'
import type { Workbench } from '../core/workbench'
import { explorerNodeOf, inputOf } from '../menus/targets'
import type { PaneLocation } from '../services/panes'
import { getSsisCanvasController } from '../ssis-studio/canvas/canvas-registry'
import { outputCommands } from './output-commands'
import { serverItems } from './query'

/** Dock-workspace layout close hooks that App attaches while mounted and detaches on unmount. */
export interface LayoutCloseHost {
  /** The window's last layout write before it closes: popout windows the close takes leave the saved layout as it is. */
  flushLayout(): Promise<void>
  /** The close `flushLayout` prepared for did not happen. */
  layoutCloseCancelled(): void
}

/** What the shell commands need from the React app: the dock workspace, the Connect dialog, and Object Explorer. */
export interface ShellHost {
  /** Runs the server-disconnect preflight; successful disconnect may also remove its Explorer membership. */
  disconnect(connectionId: string, removeFromExplorer?: boolean): Promise<void>
  /** Removes an offline root, preserving target associations and saved profiles. */
  removeConnection(connectionId: string): void | Promise<void>
  /**
   * Shows a pane; `focus` also moves keyboard focus into it, as SSMS's F8 does for Object Explorer. `raise` brings the popout
   * window that holds it to the front; `raiseInactive` brings that window to the top (restored) through main without activating
   * it, so keyboard focus stays where it is.
   */
  reveal(pane: PaneId, options?: { focus?: boolean; raise?: boolean; raiseInactive?: boolean }): void
  manageLayouts(mode: 'save' | 'load'): void
  resetLayout(): void
  showConnect(): void
  /** Reconnects an offline target, prompting when the connection needs attention. Object Explorer then takes the focus;
   *  with `keepFocus` it goes to the active document instead. */
  reconnect(connectionId: string, options?: { readonly keepFocus?: boolean }): Promise<void> | void
  /** Opens the Connection Environment dialog for a connected server. */
  editEnvironment(connectionId: string): void
  /** Closes a panel as its × button does: its content and state are kept for when it is shown again. */
  closePane(pane: PaneId): void
  paneLocation(pane: PaneId): PaneLocation
  /** Docks a panel at a side of the query editor (of Object Explorer, for the editor itself), as the old Move list did. */
  dockPaneAt(pane: PaneId, side: DockSide): void
  /** Moves a panel into another panel's group, as a tab beside it. */
  tabPaneWith(pane: PaneId, other: PaneId): void
  /** Moves a panel into a new OS window of its own. */
  movePaneToWindow(pane: PaneId): void
  /** Docks a popped-out panel back in the main window, where it was. */
  movePaneToMainWindow(pane: PaneId): void
  /** Whether `pane` may move into a new OS window; defaults to SQL's `canPopOut`. */
  canPopOut?(pane: PaneId): boolean
}
/** What the shell commands need from SSIS Studio's outer `DockShell`. */
export interface SsisShellHost {
  reveal(pane: SsisPaneId, options?: { focus?: boolean; raise?: boolean; raiseInactive?: boolean }): void
  manageLayouts(mode: 'save' | 'load'): void
  resetLayout(): void
  closePane(pane: SsisPaneId): void
  paneLocation(pane: SsisPaneId): PaneLocation
  dockPaneAt(pane: SsisPaneId, side: DockSide): void
  tabPaneWith(pane: SsisPaneId, other: SsisPaneId): void
  movePaneToWindow(pane: SsisPaneId): void
  movePaneToMainWindow(pane: SsisPaneId): void
  canPopOut(pane: SsisPaneId): boolean
}
export type DockSide = 'left' | 'right' | 'top' | 'bottom'

/**
 * Undo and Redo act on the focused text field outside the editor, otherwise on the query editor. While a dialog is open
 * they act only on its text fields: the editor behind it must neither change nor take focus out of the dialog. From a
 * text field's context menu they act on that field. An editor waiting behind its query's own prompt is left alone.
 */
function edit(
  documents: Workbench['documents'],
  workspace: Workbench['workspace'] | undefined,
  monaco: Workbench['monaco'] | undefined,
  command: 'undo' | 'redo',
  args?: CommandArgs
): void {
  // The menu has put focus back in the field, which may be one of the editor's find inputs.
  // In the window the user is in: a popout's fields are in its own document.
  const input = inputOf(args)
  if (input) { (input.element.ownerDocument ?? document).execCommand(command); return }
  const surface = pendingFocusedWindow()?.document ?? windows.activeDocument() ?? document
  const modal = modalOpen() || !!surface.querySelector?.('[aria-modal="true"]')
  if (args?.target?.kind !== 'editor') {
    const focused = surface.activeElement
    const textInput = isElement(focused) && (focused.matches('input, textarea') || focused.isContentEditable)
    if (textInput && !focused.closest('.monaco-editor')) {
      if (!modal || focused.closest('[aria-modal="true"]')) surface.execCommand(command)
      return
    }
    if (isElement(focused) && focused.closest('.monaco-editor')) {
      const focusedMonaco = monaco?.editor?.getEditors?.().find(ed => {
        const dom = ed.getDomNode?.()
        return ed.hasTextFocus?.() || (!!dom && dom.contains(focused))
      })
      if (focusedMonaco) {
        if (!modal || focused.closest('[aria-modal="true"]')) focusedMonaco.trigger('menu', command, null)
        return
      }
      // Inside a Monaco editor belonging to SSIS Studio (e.g. ScriptEditorTab without monaco registry): never fall through to SQL Workbench.
      if (focused.closest('[data-workspace="ssis"], [data-workspace="ssis-popout"]')) return
    }
    if (!modal && isElement(focused) && focused.closest('[data-ssis-canvas="true"], [data-ssis-designer="canvas"]')) {
      const ssisCanvas = getSsisCanvasController()
      if (ssisCanvas) {
        if (command === 'undo') ssisCanvas.undo()
        else ssisCanvas.redo()
        return
      }
    }
  }
  // Never mutate the hidden SQL Workbench editor while another workspace (SSIS Studio) is active in the target window,
  // unless focus is in a popped-out SQL editor window or targeted directly at an editor.
  if (args?.target?.kind !== 'editor') {
    const main = mainDocument()
    const surfaceWorkspace = surface.defaultView
      ? (surface === main ? workspace?.active : windows.workspaceOf(surface.defaultView))
      : workspace?.active
    if (surfaceWorkspace && surfaceWorkspace !== 'sql') return
  }
  // A table designer has no text to undo: its fields undo their own text above.
  const targetId = args?.target?.kind === 'editor' ? args.target.tabId : documents.getSnapshot().activeId
  if (modal || !documents.getSnapshot().documents.length || documents.isCustom(targetId)) return
  const editor = (args?.target?.kind === 'editor' ? documents.editorOf?.(targetId) : undefined) ?? documents.boundEditor
  if (!editor || editor.getContainerDomNode?.()?.ownerDocument?.querySelector?.('[aria-modal="true"]')) return
  // An editor waiting behind its query's own prompt does not change: the command goes to the prompt.
  if (promptHolds(editor)) return
  focusWindowOf(editor.getContainerDomNode?.())
  editor.focus()
  editor.trigger('menu', command, null)
}

const rawPaneOf = (args?: CommandArgs): PaneId | SsisPaneId | undefined =>
  args?.target?.kind === 'dockTab' || args?.target?.kind === 'explorerTools' ? args.target.pane : undefined
const sqlPaneOf = (args?: CommandArgs): PaneId | undefined => {
  if (args?.target?.kind === 'explorerTools') return args.target.pane
  if (args?.target?.kind === 'dockTab' && args.target.workspace !== 'ssis' && (paneIds as readonly string[]).includes(args.target.pane)) {
    return args.target.pane as PaneId
  }
  return undefined
}
const ssisPaneOf = (args?: CommandArgs): SsisPaneId | undefined => {
  if (args?.target?.kind === 'dockTab' && isSsisPaneId(args.target.pane)) return args.target.pane
  return undefined
}

/** Commands still permitted from main after a shell render fault unmounts the React UI. */
export const shellFaultAllowedCommands: ReadonlySet<CommandId> = new Set([
  'window.close',
  'file.autoRecoverNow',
  'developer.reloadWindow',
  'developer.toggleDevTools',
  'edit.copy',
  'edit.selectAll'
])

/** Commands delivered over `api.onCommand` that must not switch the active document before running (lifecycle, workspace switches, SSIS follower panes, and developer tools). */
export const passiveMainChannelCommands: ReadonlySet<CommandId> = new Set<CommandId>([
  'window.close', 'file.autoRecoverNow', 'workspace.switchSql', 'workspace.switchSsis', 'workspace.toggle',
  'ssisWindow.variables', 'ssisWindow.properties', 'ssisWindow.columnLineage',
  'developer.reloadWindow', 'developer.toggleDevTools'
])

/**
 * Subscribes to main's file-open and command channels for the workbench's full lifetime (outside React) so a render
 * fault never drops `rendererReady` or `window.close`. Once `isFaulted()` is true, only recovery/exit commands run
 * and incoming dropped/CLI files are released rather than mutating the hidden workbench. A file that opens takes the keyboard.
 */
export function bindMainChannel(
  api: Pick<VariaApi, 'onFilesOpened' | 'onCommand'>,
  { commands, files, documents, onMenuCommand }: { readonly commands: Pick<Workbench['commands'], 'execute' | 'effectiveWorkspace'>; readonly files: Pick<Workbench['files'], 'adopt' | 'release'>; readonly documents: Pick<Workbench['documents'], 'focusActive'>; readonly onMenuCommand?: (id: CommandId) => void },
  isFaulted: () => boolean
): Disposable {
  // Main hands over files from the command line and drops once the page subscribes to commands, so onFilesOpened comes first.
  const stopFilesOpened = api.onFilesOpened(opened => {
    if (isFaulted()) { void files.release(opened.files).catch(() => {}); return }
    void files.adopt(opened).then(adopted => { if (adopted && !isFaulted()) focusOpened(documents, () => commands.effectiveWorkspace() === 'ssis') })
  })
  const stopCommands = api.onCommand(id => {
    if (!isCommandId(id)) return
    const faulted = isFaulted()
    if (faulted && !shellFaultAllowedCommands.has(id)) return
    if (!faulted && !passiveMainChannelCommands.has(id)) onMenuCommand?.(id)
    void commands.execute(id, undefined, 'menu')
  })
  return { dispose: () => { stopCommands(); stopFilesOpened() } }
}

/**
 * Handles `window.close` for the workbench's full lifetime (outside React), so a render fault that unmounts App never
 * tears down main's close, hot-exit or AutoRecover flow. While App is mounted it attaches a `LayoutCloseHost` for the
 * dock workspace; when unmounted, editorGroups' hooks still run and dock flush no-ops cleanly.
 */
export function windowCloseContribution(
  { commands, files, longRuns, startupReconnect, editorGroups, ssisEditorGroups, ssisStudio, settings, api }: Pick<Workbench, 'commands' | 'files' | 'longRuns' | 'startupReconnect'> & Partial<Pick<Workbench, 'editorGroups' | 'ssisEditorGroups' | 'ssisStudio' | 'settings'>> & { readonly api?: Pick<VariaApi, 'beginClose' | 'closeWindowCancelled'> },
  layoutHost: () => LayoutCloseHost | null | undefined,
  beginClose?: () => Promise<void>
): Disposable {
  // Remembering the layout is best-effort; a failed preferences write must never prevent exit.
  // A long run (Create Catalog, a restore) would be stopped part way by the close (its request is cancelled as the page unloads), so the close is refused.
  let pending: Promise<void> | undefined
  return commands.register('window.close', { run: () => {
    pending ??= (async () => {
      const paused = startupReconnect.beginManual(true)
      let enteredFiles = false
      try {
        if (beginClose) await beginClose()
        else if (api?.beginClose) await api.beginClose()
        else if (typeof window !== 'undefined' && window.varia?.beginClose) await window.varia.beginClose()
        if (settings?.pendingOptions && !await settings.confirmOptionsClose()) return
        // Options can be edited again while the close awaits another document.
        const refusal = () => longRuns.closeRefusal() ?? (settings?.pendingOptions ? 'Options changed while closing. Review your changes before quitting.' : undefined)
        enteredFiles = true
        // Register close immediately. Accepted handoffs may need document idle, so drain them before taking that lock.
        await files.closeWindow(async () => {
          editorGroups?.prepareClose()
          ssisEditorGroups?.prepareClose()
          await layoutHost()?.flushLayout().catch(() => {})
        }, refusal, ssisStudio?.dirtyCloseGuard, startupReconnect.whenActiveSettled())
      } finally {
        pending = undefined
        // An approved exit keeps admission paused until workbench disposal, including after main acknowledges close.
        if (!files.exiting) {
          if (!enteredFiles) {
            if (api?.closeWindowCancelled) api.closeWindowCancelled()
            else if (typeof window !== 'undefined') window.varia?.closeWindowCancelled?.()
          }
          paused.dispose()
          layoutHost()?.layoutCloseCancelled()
          editorGroups?.closeCancelled()
          ssisEditorGroups?.closeCancelled()
        }
      }
    })()
    return pending
  } })
}

/**
 * Commands the React shell carries out while App is mounted (`window.close` lives in `windowCloseContribution` for the
 * workbench's full lifetime). The panel commands act on the panel whose tab menu runs them.
 */
export function shellContribution(
  { commands, documents, quickInput, connections, shellOptions, longRuns, editorGroups, startupReconnect, backend, workspace, monaco, output, queries, results, notifications, ssisPanes }: Pick<Workbench, 'commands' | 'documents' | 'quickInput' | 'connections' | 'queries' | 'output' | 'shellOptions' | 'longRuns' | 'results' | 'notifications'> & Partial<Pick<Workbench, 'files' | 'startupReconnect' | 'editorGroups' | 'backend' | 'ssisStudio' | 'ssisPanes' | 'workspace' | 'monaco'>>,
  host: ShellHost,
  getSsisHost?: () => SsisShellHost | null | undefined
): Disposable {
  const isSsisTarget = (args?: CommandArgs): boolean => {
    if (args?.target?.kind === 'dockTab' && args.target.workspace) return args.target.workspace === 'ssis'
    if (args?.target?.kind === 'explorerTools') return false
    const pane = rawPaneOf(args)
    if (pane && isSsisPaneId(pane) && pane !== 'editor') return true
    return commands.effectiveWorkspace(args) === 'ssis'
  }
  const located = (args: CommandArgs | undefined, location: PaneLocation) => {
    if (isSsisTarget(args)) {
      const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
      return !!ssis && !!pane && ssis.paneLocation(pane) === location
    }
    const pane = sqlPaneOf(args)
    return !!pane && host.paneLocation(pane) === location
  }
  const open = (args: CommandArgs | undefined) => {
    if (isSsisTarget(args)) {
      const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
      return !!ssis && !!pane && ssis.paneLocation(pane) !== 'closed'
    }
    const pane = sqlPaneOf(args)
    return !!pane && host.paneLocation(pane) !== 'closed'
  }
  const dockAt = (side: DockSide) => ({
    when: open,
    run: (args?: CommandArgs) => {
      if (isSsisTarget(args)) {
        const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
        if (ssis && pane) ssis.dockPaneAt(pane, side)
        return
      }
      const pane = sqlPaneOf(args)
      if (pane) host.dockPaneAt(pane, side)
    }
  })
  // Beside another open panel in the main window, never itself.
  const tabWith = (other: PaneId) => ({
    when: (args?: CommandArgs) => !isSsisTarget(args) && open(args) && sqlPaneOf(args) !== other && host.paneLocation(other) !== 'closed' && host.paneLocation(other) !== 'window',
    run: (args?: CommandArgs) => { const pane = sqlPaneOf(args); if (pane) host.tabPaneWith(pane, other) }
  })
  const ssisTabWith = (other: SsisPaneId) => ({
    when: (args?: CommandArgs) => {
      const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
      return isSsisTarget(args) && !!ssis && !!pane && pane !== other && ssis.paneLocation(pane) !== 'closed' && ssis.paneLocation(other) !== 'closed' && ssis.paneLocation(other) !== 'window'
    },
    run: (args?: CommandArgs) => {
      const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
      if (ssis && pane) ssis.tabPaneWith(pane, other)
    }
  })
  const closePane = {
    when: open,
    run: (args?: CommandArgs) => {
      if (isSsisTarget(args)) {
        const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
        if (ssis && pane) ssis.closePane(pane)
        return
      }
      const pane = sqlPaneOf(args)
      if (pane) host.closePane(pane)
    }
  }
  const offline = (connection: ReturnType<typeof connections.get>) => !!connection?.lost && (!connection.lifecycle || connection.lifecycle.state === 'disconnected' || connection.lifecycle.state === 'lost')
  const connected = (connection: ReturnType<typeof connections.get>) => !!connection && !connection.lost && (!connection.lifecycle || connection.lifecycle.state === 'connected')
  /** The lost server a menu was opened for (undefined without one); null when the menu's node is not one, or no longer. */
  const lostNode = (args: CommandArgs | undefined) => {
    const node = explorerNodeOf(args)
    if (!node) return undefined
    const connection = connections.get(node.connectionId)
    return node.kind === 'server' && node.lost && offline(connection) && connection?.inExplorer !== false ? node : null
  }
  /**
   * Long operations retain their existing blockers. The disconnect coordinator owns running-query and transaction
   * choices so a command cannot bypass the whole-server preflight.
   */
  const disconnectRefusal = (id: string) => longRuns.disconnectRefusal(id) ?? documents.connectionBusy(id)
  const disconnect = (remove: boolean) => ({
    when: (args?: CommandArgs) => { const node = explorerNodeOf(args); return node?.kind !== 'server' || (!node.lost && connected(connections.get(node.connectionId)) && !disconnectRefusal(node.connectionId)) },
    run: (args?: CommandArgs) => {
      const node = explorerNodeOf(args)
      if (node?.kind === 'server') return remove ? host.disconnect(node.connectionId, true) : host.disconnect(node.connectionId)
      quickInput.show({
        ariaLabel: remove ? 'Disconnect and Remove from Explorer' : 'Disconnect from Server', placeholder: 'Select a server to disconnect', noun: 'servers',
        items: serverItems(connections.live().filter(connection => connected(connection) && connection.inExplorer !== false), disconnectRefusal), onDidAccept: item => remove ? host.disconnect(item.id, true) : host.disconnect(item.id)
      })
    }
  })
  const remove = {
    when: (args?: CommandArgs) => lostNode(args) !== null,
    run: (args?: CommandArgs) => {
      const node = lostNode(args)
      if (node) return host.removeConnection(node.connectionId)
      quickInput.show({
        ariaLabel: 'Remove from Explorer', placeholder: 'Select a disconnected server to remove from Explorer', noun: 'servers',
        items: serverItems(connections.getSnapshot().filter(connection => offline(connection) && connection.inExplorer !== false)), onDidAccept: item => host.removeConnection(item.id)
      })
    }
  }
  const registrations = [
    // Focus moves there too, so the F5 that follows refreshes Object Explorer rather than executing the query. Search Objects'
    // Reveal keeps it in its hits, and brings a popout window that holds Object Explorer to the top without activating it.
    commands.register('window.explorer', { run: args => host.reveal('explorer', args?.keepFocus ? { raiseInactive: true } : { focus: true }) }),
    // The box asks for focus itself once shown, as revealing a hidden pane mounts it on a later render.
    commands.register('window.editor', { run: () => {
      const activeId = documents.getSnapshot().activeId
      if (!editorGroups?.isPoppedOut(activeId)) host.reveal('editor', { focus: true, raise: true })
      if (activeId) documents.focusActive()
    } }),
    ...outputCommands({ commands, documents, editorGroups, queries, output, results, notifications }),
    commands.register('layout.save', { run: args => { if (isSsisTarget(args)) getSsisHost?.()?.manageLayouts('save'); else host.manageLayouts('save') } }),
    commands.register('layout.load', { run: args => { if (isSsisTarget(args)) getSsisHost?.()?.manageLayouts('load'); else host.manageLayouts('load') } }),
    commands.register('layout.reset', { run: args => { if (isSsisTarget(args)) getSsisHost?.()?.resetLayout(); else host.resetLayout() } }),
    commands.register('edit.undo', { when: args => inputOf(args)?.canUndo ?? true, run: args => edit(documents, workspace, monaco, 'undo', args) }),
    commands.register('edit.redo', { when: args => inputOf(args)?.canRedo ?? true, run: args => edit(documents, workspace, monaco, 'redo', args) }),
    commands.register('connection.connect', { run: () => host.showConnect() }),
    // From a server node's menu, that server; otherwise the user picks one.
    commands.register('connection.disconnect', disconnect(false)),
    commands.register('connection.disconnectAndRemove', disconnect(true)),
    // A server node's menu labels that server; otherwise the active query's server, else the user picks a connected one.
    commands.register('connection.environment', {
      when: args => { const node = explorerNodeOf(args); return node?.kind !== 'server' || (!node.lost && connections.isLive(node.connectionId)) },
      run: args => {
        const node = explorerNodeOf(args)
        if (node?.kind === 'server') return host.editEnvironment(node.connectionId)
        const active = documents.active?.connectionId
        if (active && connections.isLive(active)) return host.editEnvironment(active)
        quickInput.show({
          ariaLabel: 'Set Connection Environment', placeholder: 'Select a server to label', noun: 'servers',
          items: serverItems(connections.live()), onDidAccept: item => host.editEnvironment(item.id)
        })
      }
    }),
    // A lost server's menu reconnects that server; otherwise the active query's lost connection, else the user picks
    // among the lost ones.
    commands.register('connection.reconnect', {
      when: args => lostNode(args) !== null,
      run: args => {
        const node = lostNode(args)
        const reconnect = (id: string) => args?.keepFocus ? host.reconnect(id, { keepFocus: true }) : host.reconnect(id)
        if (node) return reconnect(node.connectionId)
        const association = documents.active?.targetId ?? documents.active?.connectionId
        const active = association ? connections.get(association) : undefined
        if (offline(active) && active) return reconnect(active.id)
        quickInput.show({
          ariaLabel: 'Reconnect', placeholder: 'Select a disconnected server to reconnect', noun: 'servers',
          items: serverItems(connections.getSnapshot().filter(connection => offline(connection) && connection.inExplorer !== false)), onDidAccept: item => reconnect(item.id)
        })
      }
    }),
    commands.register('connection.reconnectAll', {
      when: () => {
        if (!startupReconnect) return true
        const state = backend?.getSnapshot().state
        return state?.status === 'ready' && startupReconnect.canReconnectAll()
      },
      unavailable: () => {
        if (!startupReconnect || backend?.getSnapshot().state.status !== 'ready' || startupReconnect.canReconnectAll()) return
        const targets = startupReconnect.interactiveReconnectTargets()
        if (!targets.length) return
        const names = targets.slice(0, 3).map(target => target.details.displayName ?? targetServerName(target.options))
        const list = names.join(', ') + (targets.length > names.length ? ` and ${targets.length - names.length} more` : '')
        const action = targets.every(target => targetUsesPassword(target.options) && !target.credential) ? 'a password' : 'interactive sign-in'
        return `${list} ${targets.length === 1 ? 'requires' : 'require'} ${action}. Select a server and choose Reconnect…`
      },
      run: () => {
        const state = backend?.getSnapshot().state
        if (state?.status === 'ready') startupReconnect?.reconnectAll(state.generation)
      }
    }),
    commands.register('connection.removeFromExplorer', remove),
    commands.register('connection.removeLost', remove),
    commands.register('pane.moveToNewWindow', {
      when: args => {
        if (windows.popoutCount('panel') >= popoutLimits.maxWindows) return false
        if (isSsisTarget(args)) {
          const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
          return !!ssis && !!pane && ssis.canPopOut(pane) && ssis.paneLocation(pane) === 'grid'
        }
        const pane = sqlPaneOf(args)
        return !!pane && (host.canPopOut ? host.canPopOut(pane) : canPopOut(pane)) && located(args, 'grid')
      },
      run: args => {
        if (isSsisTarget(args)) {
          const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
          if (ssis && pane) ssis.movePaneToWindow(pane)
          return
        }
        const pane = sqlPaneOf(args)
        if (pane) host.movePaneToWindow(pane)
      }
    }),
    commands.register('pane.moveToMainWindow', {
      when: args => located(args, 'window'),
      run: args => {
        if (isSsisTarget(args)) {
          const ssis = getSsisHost?.(), pane = ssisPaneOf(args)
          if (ssis && pane) ssis.movePaneToMainWindow(pane)
          return
        }
        const pane = sqlPaneOf(args)
        if (pane) host.movePaneToMainWindow(pane)
      }
    }),
    commands.register('pane.close', closePane),
    commands.register('pane.closeEditor', closePane),
    commands.register('pane.closeSsisEditor', closePane),
    commands.register('pane.dockLeft', dockAt('left')),
    commands.register('pane.dockRight', dockAt('right')),
    commands.register('pane.dockTop', dockAt('top')),
    commands.register('pane.dockBottom', dockAt('bottom')),
    commands.register('pane.tabWithExplorer', tabWith('explorer')),
    commands.register('pane.tabWithEditor', tabWith('editor')),
    commands.register('pane.tabWithSolutionExplorer', ssisTabWith('solutionExplorer')),
    commands.register('pane.tabWithSsisEditor', ssisTabWith('editor')),
    commands.register('pane.tabWithVariables', ssisTabWith('variables')),
    commands.register('pane.tabWithSearch', ssisTabWith('search')),
    commands.register('pane.tabWithProperties', ssisTabWith('properties')),
    commands.register('pane.tabWithColumnLineage', ssisTabWith('columnLineage')),
    ...(['solutionExplorer', 'variables', 'search', 'properties', 'columnLineage'] as const).map(pane =>
      commands.register(`ssisWindow.${pane}` as const, {
        run: () => {
          const ssis = getSsisHost?.()
          if (!ssis) return
          const visible = ssisPanes ? !!ssisPanes.getSnapshot()[pane] : ssis.paneLocation(pane) !== 'closed'
          if (visible) ssis.closePane(pane)
          else ssis.reveal(pane, { focus: true })
        }
      })
    ),
    commands.register('window.togglePanelTabs', { run: () => shellOptions.togglePanelTabs() })
  ]
  return { dispose: () => registrations.forEach(registration => registration.dispose()) }
}
