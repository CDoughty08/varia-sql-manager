import { commandAllowsProvider, commandAllowsWorkspace, commandDescriptor, isCommandId, paletteLabel, type CommandId } from '../../../shared/commands/catalog'
import { contextRecord, type ContextKeys } from '../../../shared/commands/context-keys'
import type { WorkspaceId } from '../../../shared/workspace'
import { explorerNodeProvider } from '../../../shared/providers'
import { compileWhen, evaluateWhen } from '../../../shared/commands/when'
import { onUnexpectedError } from './errors'
import { Emitter } from './events'
import { SnapshotStore } from './store'
import type { CommandArgs, Disposable } from './types'

export type CommandSource = 'keybinding' | 'menu' | 'palette' | 'toolbar' | 'api'
export interface CommandHandler {
  /** Pin the implicit target before observers can move focus or a command can yield. */
  capture?(args?: CommandArgs): CommandArgs | undefined
  run(args?: CommandArgs): void | Promise<void>
  /** Live keys for a command acting on another document. Keep checks and toggle state tied to that target. */
  targetState?(args?: CommandArgs): Partial<Pick<ContextKeys, 'ssisPackageShown' | 'ssisActivePackageRunning' | 'activeDocumentProvider' | 'activeDocumentIsQuery' | 'activeDocumentConnected' | 'activeDocumentIsMultiServer' | 'queryRunning' | 'queryCanceling' | 'hasResults' | 'hasResultSets' | 'hasExecutionPlan' | 'hasClientStatistics' | 'outputPaneVisible' | 'resultsColumnProfile' | 'resultsCellPreview' | 'resultsProfileSelectedOnly' | 'resultsRowSize' | 'resultsTabs' | 'resultsWhitespaceSpaces' | 'resultsWhitespaceAll' | 'resultsSortTextChars' | 'resultsSortTextBytes'>>
  when?(args?: CommandArgs): boolean
  /** Why the command is unavailable now, when it can say (a greyed action's reason): a key that reaches it, or the palette's greyed row, shows this. */
  unavailable?(args?: CommandArgs): string | undefined
  /** The palette's title for what the command acts on now, where it differs from the catalogue's (a shared Enable says "Enable Job"
   *  with a job selected, "Enable Alert" with an alert); undefined keeps the catalogue's. */
  title?(args?: CommandArgs): string | undefined
}
export interface CommandEvent { readonly id: CommandId; readonly source: CommandSource }
/** The command banner's message; a warning (`kind`) is shown as a notice, not as a failure. */
export interface CommandSnapshot { readonly error: string; readonly kind?: 'warning' }

const maxErrorLength = 300
// Before the workbench supplies its context, every key is false and no platform is assumed.
const unknownState = contextRecord('linux', { isLinux: false })
const truncate = (text: string) => { const characters = [...text]; return characters.length > maxErrorLength ? characters.slice(0, maxErrorLength - 1).join('') + '…' : text }

/**
 * Command handlers by catalogue id. `run` is the programmatic path (it honours only the handler's own `when`);
 * `execute` is every user path: keys, menus, the toolbar, and the palette. It applies the modal rule and the catalogue
 * precondition, reports failures in the error snapshot, and never rejects.
 */
export class CommandService extends SnapshotStore<CommandSnapshot> implements Disposable {
  private handlers = new Map<CommandId, CommandHandler>()
  private warned = new Set<string>()
  private willExecute = new Emitter<CommandEvent>()
  private didExecute = new Emitter<CommandEvent>()
  private handlersChanged = new Emitter<void>()
  private readonly state: (workspace?: WorkspaceId, documentId?: string) => ContextKeys
  private readonly modalOpen: () => boolean
  private readonly held: (id: CommandId, args?: CommandArgs) => boolean
  private readonly workspace?: () => WorkspaceId
  /** `held`: whether something that waits holds the command's target (a query's own prompt holds its output), taking the
   *  focus to it; a user's command for it then does nothing. */
  constructor(options: { state?: (workspace?: WorkspaceId, documentId?: string) => ContextKeys; modalOpen?: () => boolean; held?: (id: CommandId, args?: CommandArgs) => boolean; workspace?: () => WorkspaceId } = {}) {
    super({ error: '' })
    this.state = options.state ?? (() => unknownState)
    this.modalOpen = options.modalOpen ?? (() => false)
    this.held = options.held ?? (() => false)
    this.workspace = options.workspace
  }
  /** Refreshes command enablement when the effective workspace or the visibility of a command's window changes. */
  notifyWorkspaceChanged(): void { this.handlersChanged.emit() }
  /** Effective workspace for `args`: honours explicit `args.state.activeWorkspace`, else the active window's workspace override (`'sql'` in popouts), else the main window's workspace. */
  effectiveWorkspace(args?: CommandArgs): WorkspaceId { return this.stateFor(args).activeWorkspace }
  register(id: CommandId, handler: CommandHandler): Disposable {
    if (this.handlers.has(id)) throw new Error(`Command already registered: ${id}`)
    this.handlers.set(id, handler)
    this.handlersChanged.emit()
    return { dispose: () => {
      if (this.handlers.get(id) !== handler) return
      this.handlers.delete(id)
      this.handlersChanged.emit()
    } }
  }
  has(id: CommandId): boolean { return this.handlers.has(id) }
  canRun(id: CommandId, args?: CommandArgs): boolean {
    const handler = this.handlers.get(id)
    return !!handler && (handler.when?.(args) ?? true)
  }
  /** Whether a user can run the command now: it has a handler, its precondition holds, and the handler's `when` agrees. */
  isEnabled(id: CommandId, args?: CommandArgs): boolean {
    const handler = this.handlers.get(id)
    if (!handler) return false
    try {
      const { precondition } = commandDescriptor(id), base = this.stateFor(args)
      const state = handler.targetState ? { ...base, ...handler.targetState(args) } : base
      if (!commandAllowsWorkspace(id, state.activeWorkspace)) return false
      // A command for another engine than the document's, or than the object or Explorer selection it runs on, is
      // unavailable (`providers`). An Object Explorer node's own engine counts, selected or not: its menu, row buttons,
      // jump menu and toolbars all pass it as the target; a search result's arguments stand its engine in.
      const node = args?.target?.kind === 'explorer' ? args.target.node : undefined
      const onObject = !!node || args?.target?.kind === 'searchHit'
      if (!commandAllowsProvider(id, node ? { ...state, explorerSelectionProvider: explorerNodeProvider(node) } : state, onObject)) return false
      if (precondition !== undefined && !evaluateWhen(compileWhen(precondition), state)) return false
      return handler.when?.(args) ?? true
    } catch (error) { onUnexpectedError(error); return false }
  }
  /** Why the command is unavailable now, when its handler can say; undefined otherwise (and for an enabled one, which callers check first). */
  unavailableReason(id: CommandId, args?: CommandArgs): string | undefined {
    try { return this.handlers.get(id)?.unavailable?.(args) } catch (error) { onUnexpectedError(error); return undefined }
  }
  /** The handler's title for the command's current target, or undefined to use the catalogue's (and its settings template). */
  titleFor(id: CommandId, args?: CommandArgs): string | undefined {
    try { return this.handlers.get(id)?.title?.(args) } catch (error) { onUnexpectedError(error); return undefined }
  }
  /** Whether a toggle command is on: for a menu's target (`args`), by the keys the target stands in (a results grid's own
   *  orientation, not the focused grid's). */
  isToggled(id: CommandId, args?: CommandArgs): boolean {
    const { toggled } = commandDescriptor(id)
    if (toggled === undefined) return false
    try {
      const state = this.stateFor(args), target = this.handlers.get(id)?.targetState?.(args)
      return evaluateWhen(compileWhen(toggled), target ? { ...state, ...target } : state)
    } catch (error) { onUnexpectedError(error); return false }
  }
  /** The keys a command's precondition reads: the workbench's, as the document `CommandArgs.judgedBy` names has them, with those its menu target stands in (`CommandArgs.state`). */
  private stateFor(args: CommandArgs | undefined): ContextKeys {
    const effectiveWorkspace = args?.state?.activeWorkspace ?? this.workspace?.()
    const base = this.state(effectiveWorkspace, args?.judgedBy)
    // Every button names its workspace: only one that stands in more keys needs a copy of them all.
    const merged = args?.state && Object.keys(args.state).some(key => key !== 'activeWorkspace') ? { ...base, ...args.state } : base
    return effectiveWorkspace && effectiveWorkspace !== merged.activeWorkspace
      ? { ...merged, activeWorkspace: effectiveWorkspace }
      : merged
  }
  async run(id: CommandId, args?: CommandArgs): Promise<void> {
    const handler = this.handlers.get(id)
    if (!handler) throw new Error(`Unknown command: ${id}`)
    args = handler.capture?.(args) ?? args
    if (handler.when && !handler.when(args)) return
    await handler.run(args)
  }
  /** Runs a command for a user; resolves to whether it ran. */
  async execute(id: CommandId, args: CommandArgs | undefined, source: CommandSource): Promise<boolean> {
    try {
      // A menu click can arrive before the renderer has registered every handler.
      if (!isCommandId(id) || !this.handlers.has(id)) { this.warnOnce(id); return false }
      if (source !== 'api' && !commandDescriptor(id).allowInModal && this.modalOpen()) return false
      args = this.handlers.get(id)?.capture?.(args) ?? args
      if (source !== 'api' && this.held(id, args)) return false
      // Native menu state can be 50 ms stale, so enablement is checked again here.
      if (!this.isEnabled(id, args)) {
        // A key does nothing visible for a greyed command; one that knows why says so, as a notice, since nothing failed (a menu
        // shows the item greyed, and the palette its row with this reason).
        if (source === 'keybinding') { const reason = this.unavailableReason(id, args); if (reason) this.publish({ error: truncate(reason), kind: 'warning' }) }
        return false
      }
      this.willExecute.emit({ id, source })
      const handler = this.handlers.get(id)
      if (!handler) return false
      try { await handler.run(args) }
      catch (error) {
        this.publish({ error: truncate(`Could not run “${paletteLabel(id)}”: ${error instanceof Error ? error.message : 'The command failed.'}`) })
        onUnexpectedError(error)
        return false
      }
      this.didExecute.emit({ id, source })
      return true
    } catch (error) { onUnexpectedError(error); return false }
  }
  onWillExecute(listener: (event: CommandEvent) => void): Disposable { return this.willExecute.subscribe(listener) }
  onDidExecute(listener: (event: CommandEvent) => void): Disposable { return this.didExecute.subscribe(listener) }
  onDidChangeHandlers(listener: () => void): Disposable { return this.handlersChanged.subscribe(listener) }
  /** Clears the banner, or only `message` when given, so a box that reported its own refusal takes back that one alone. */
  clearError(message?: string): void {
    const { error } = this.getSnapshot()
    if (error && (message === undefined || error === truncate(message))) this.publish({ error: '' })
  }
  /** Shows a failure outside a command (a menu that could not render) in the command banner. */
  reportError(message: string): void { this.publish({ error: truncate(message) }) }
  /** Shows a warning in the command banner: something worked, but the user should know more (a script's warnings). */
  reportWarning(message: string): void { this.publish({ error: truncate(message), kind: 'warning' }) }
  private warnOnce(id: string): void {
    if (this.warned.has(id)) return
    this.warned.add(id)
    console.warn(`Command ${JSON.stringify(id).slice(0, 80)} has no handler.`)
  }
  dispose(): void {
    this.handlers.clear()
    this.willExecute.dispose(); this.didExecute.dispose(); this.handlersChanged.dispose()
    this.clearListeners()
  }
}
