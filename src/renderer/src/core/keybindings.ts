import { actsOnTab, commandAllowsWorkspace, type CommandId } from '../../../shared/commands/catalog'
import type { WorkspaceId } from '../../../shared/workspace'
import { findConflicts, isBlockingConflict } from '../../../shared/commands/conflicts'
import { contextRecord, type ContextKeys } from '../../../shared/commands/context-keys'
import { chordFromEvent, defaultRules, keybindingLabel, workbenchRules, type KeybindingLabel, type KeyEventLike, type Platform, type ResolvedRule } from '../../../shared/commands/keybindings'
import { menuCommandIds, menuMayShowChords } from '../../../shared/commands/menus'
import { evaluateWhen } from '../../../shared/commands/when'
import type { CommandService } from './commands'
import { onUnexpectedError } from './errors'
import type { CommandArgs, Disposable } from './types'

/** The parts of a `KeyboardEvent` the dispatcher reads and calls, so tests can pass plain objects. */
export interface KeyDownEvent extends KeyEventLike {
  readonly view?: Window | null
  readonly defaultPrevented: boolean
  readonly repeat: boolean
  preventDefault(): void
  stopPropagation(): void
}
/**
 * The title-bar and context menus as the dispatcher sees them (`MenuService`): they see every key first while they own
 * the keyboard, and on Windows and Linux they own F10, Alt plus a menu's letter, and a bare Alt tap.
 */
export interface MenuKeyRouter {
  noteKeyDown(event: KeyDownEvent): void
  ownsKeyboard(): boolean
  /** The document whose tab the open menu is for, if any: a two-part chord begun over the menu acts on it. */
  menuTab?(): string | undefined
  handleKeyDown(event: KeyDownEvent): 'consumed' | 'passthrough'
  handleAccessKey(chord: string, event: KeyDownEvent): boolean
  handleKeyUp(event: KeyDownEvent): void
}
export interface KeybindingServiceOptions {
  readonly platform: Platform
  readonly commands: Pick<CommandService, 'execute'>
  readonly context: { get(): ContextKeys }
  readonly modalOpen: () => boolean
  readonly editorHasTextFocus: () => boolean
  /** Whether a focus target is inside the query editor; focus moving within it keeps a pending chord prefix. */
  readonly editorContains?: (target: EventTarget | null) => boolean
  /** Defaults to the catalogue's rules for the platform. */
  readonly rules?: readonly ResolvedRule[]
  /** What to do with conflicting rules: development builds throw, production logs and keeps the first rule. */
  readonly onConflict?: 'throw' | 'log'
  /** The clock for the chord prefix's lifetime; defaults to `Date.now`, as Monaco's. */
  readonly now?: () => number
  readonly menus?: MenuKeyRouter
  /** What a key's command acts on, when focus names it (a focused query tab: `tabId`); menus and the palette act on the active document. */
  readonly keyArgs?: (command: CommandId) => CommandArgs | undefined
  /**
   * Whether Select All's key belongs to the browser (a text field's own text). Elsewhere Chromium would highlight the
   * whole page, so the command runs in its place and decides what to select, if anything.
   */
  readonly browserSelectsAll?: () => boolean
  /** Whether the surface with the focus has a handler for Select All's key (Monaco, a grid), which then sees it first. */
  readonly surfaceSelectsAll?: () => boolean
  /** Every key press, first, consumed or not: Peek peeks the row under a still pointer when its modifier goes down. Never consumes. */
  readonly keyDown?: (event: KeyDownEvent) => void
  /** Every key release, after the menus': Peek forgets a Ctrl+hover when Ctrl goes up with the pointer still. Never consumes. */
  readonly keyUp?: (event: KeyDownEvent) => void
  /** The active workspace for keybinding scoping; defaults to `context.get().activeWorkspace`. Popout SQL windows override to `'sql'`. */
  readonly workspace?: () => WorkspaceId
  /** The window lost focus, so a held key's release will not be seen: Peek drops its modifier. */
  readonly blur?: (owner?: Window) => void
}
/** A captured chord: one canonical chord (`ctrl+shift+e`), or two separated by a space after Ctrl/⌘+K (`ctrl+k ctrl+c`). */
export type CaptureListener = (chord: string, event: KeyDownEvent) => void
export interface CaptureOptions {
  /** Ctrl/⌘+K was pressed and waits for a second chord (the box shows "Ctrl+K, …"). */
  readonly onPrefix?: (chord: string, event: KeyDownEvent) => void
  /**
   * The waiting prefix was dropped without a second chord: Tab, a dead key, or a key after `nativeChordTimeout` (which
   * is then recorded on its own). The service keeps no timer, so a box that should clear itself on time uses its own.
   */
  readonly onPrefixCancel?: () => void
}
interface CaptureState { readonly onChord: CaptureListener; readonly options: CaptureOptions; prefix?: { readonly chord: string; readonly at: number } }
/** Monaco leaves chord mode 5 s after the prefix (`_scheduleLeaveChordMode`); from then on the next key is a plain key again. */
export const nativeChordTimeout = 5000
/** The one chord prefix a capture box takes in v1: Ctrl+K, or ⌘K on macOS (two-part chords are `mod+k X` in the editor). */
export const captureChordPrefix = (platform: Platform): string => platform === 'darwin' ? 'meta+k' : 'ctrl+k'

// The group commands are shared by the SQL and SSIS workspaces, even away from editor text.
const groupChords: ReadonlySet<CommandId> = new Set(['editor.splitDown', 'editor.focusPreviousGroup', 'editor.focusNextGroup'])

/**
 * The workbench's only key dispatcher: capture listeners on window, so it runs before Monaco and React. Open menus see
 * keys first, then menu access keys; otherwise it consumes a key only when a rule's `when` matches, even if the command
 * is then unavailable, and leaves every other key alone. Native rules normally belong to Monaco, except Select All
 * where the browser would select the whole window (`claimSelectAll`); after a native chord prefix in editor text
 * (Ctrl/⌘+K), the next key goes to Monaco if it comes within Monaco's chord timeout. That pass-through also delivers
 * Varia's own two-part chords (bridge keybindings), which Monaco dispatches to the catalogue. The workbench handles chords begun
 * over menus and group commands begun outside editor text.
 */
export class KeybindingService implements Disposable {
  private rules: readonly ResolvedRule[] = []
  private table: ReadonlyMap<string, readonly ResolvedRule[]> = new Map()
  private prefixes: ReadonlySet<string> = new Set()
  private groupRules: readonly ResolvedRule[] = []
  private macKeyEquivalents: ReadonlySet<string> = new Set()
  private revision = 0
  private readonly listeners = new Set<() => void>()
  /** When a native chord prefix was pressed in editor text, while Monaco waits for the chord's second key. */
  private pendingNativePrefix?: number
  /** A prefix outside editor text, with the original target if the shortcut closed a tab menu. */
  private pendingWorkbenchPrefix?: { readonly chord: string; readonly at: number; readonly menu: boolean; readonly tab?: string }
  private captureState?: CaptureState
  private controlHeld = false
  private controlPress = 0
  /** Identifies a physical Ctrl hold across wheel events. Trackpad pinches send ctrlKey without a key press. */
  get controlWheelGesture(): number | undefined { return this.controlHeld ? this.controlPress : undefined }
  private readonly detachers = new Set<() => void>()
  constructor(private readonly options: KeybindingServiceOptions) {
    const rules = options.rules ?? defaultRules(options.platform)
    this.checkConflicts(rules, options.onConflict ?? (import.meta.env?.DEV ? 'throw' : 'log'))
    this.apply(rules)
  }
  /** The catalogue's own check (a development build throws), run once on the rules the service starts with. */
  private checkConflicts(rules: readonly ResolvedRule[], onConflict: 'throw' | 'log'): void {
    const { platform } = this.options
    const conflicts = findConflicts(rules, platform).filter(conflict => isBlockingConflict(conflict, platform))
    if (!conflicts.length) return
    const message = 'Keybinding conflicts:\n' + conflicts.map(conflict => conflict.message).join('\n')
    if (onConflict === 'throw') throw new Error(message)
    console.error(message)
  }
  private apply(rules: readonly ResolvedRule[]): void {
    const { platform } = this.options
    const primary = (id: CommandId) => rules.find(rule => rule.command === id && rule.chords.length === 1)
    this.rules = rules
    this.table = workbenchRules(rules)
    // Effective rules retain the catalogue objects. A user chord for the same command is scoped to Query Editor.
    this.groupRules = defaultRules(platform).filter(rule => groupChords.has(rule.command) && rule.chords.length === 2 && rules.includes(rule))
    this.prefixes = new Set(rules.filter(rule => rule.native && rule.chords.length > 1).map(rule => rule.chords[0]))
    // A macOS menu item's ⌘ accelerator is also a key equivalent, which Chromium offers the page first and then the menu,
    // where it would run the command where its key does not apply; consuming the key stops that.
    this.macKeyEquivalents = new Set(platform === 'darwin' ? menuCommandIds.flatMap(id => {
      const rule = primary(id)
      return rule && !rule.native && menuMayShowChords(rule.chords, platform) ? [rule.chords[0]] : []
    }) : [])
  }
  /**
   * Replaces the rules every key, label and menu reads (the Shortcuts page's effective rules), then tells subscribers.
   * The rules are not scanned for conflicts again: `effectiveRules` already refused every user addition that would have
   * caused one (`validateShortcut`), and the scan costs tens of milliseconds on every swap. A pending native chord
   * prefix is kept: Monaco, not the rules, waits for the chord's second key, and still takes it within its timeout.
   */
  setRules(rules: readonly ResolvedRule[]): void {
    if (rules === this.rules) return
    this.apply(rules)
    this.revision++
    for (const listener of [...this.listeners]) {
      try { listener() } catch (error) { onUnexpectedError(error) }
    }
  }
  /** The rules in force: the catalogue's until `setRules`. */
  getRules(): readonly ResolvedRule[] { return this.rules }
  /** Counts `setRules` calls: a snapshot for `useSyncExternalStore`, so labels follow a remap. */
  getRevision(): number { return this.revision }
  /** Calls `listener` after every `setRules`. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  /**
   * Routes key presses to `onChord` instead of menus, access keys and dispatch, until the returned function is called
   * (the Shortcuts page's capture box), so this stays the only key listener. Every chord is recorded, Escape and Enter
   * included, but Tab and Shift+Tab are never captured, so focus can leave the box; modifier presses, IME composition and
   * dead keys record nothing. After Ctrl/⌘+K the next chord within `nativeChordTimeout` makes a two-part chord
   * (`ctrl+k ctrl+c`), as Monaco's would; the prefix alone goes to `onPrefix`, and dropping it to `onPrefixCancel`. A
   * menu that owns the keyboard still takes keys first. A later capture replaces an earlier one.
   */
  capture(onChord: CaptureListener, options: CaptureOptions = {}): () => void {
    const state: CaptureState = { onChord, options }
    this.captureState = state
    return () => { if (this.captureState === state) this.captureState = undefined }
  }
  /** Whether a capture box is recording keys now. */
  get capturing(): boolean { return !!this.captureState }
  private primaryRule(id: CommandId): ResolvedRule | undefined { return this.rules.find(rule => rule.command === id && rule.chords.length === 1) }
  /**
   * The label of the command's primary keybinding, for tooltips and the palette. A command bound only to a two-part
   * chord shows that ("Ctrl+K Ctrl+C"); native menus cannot, because Electron accelerators are single chords.
   */
  lookup(id: CommandId): KeybindingLabel | undefined {
    const rule = this.primaryRule(id) ?? this.rules.find(candidate => candidate.command === id)
    return rule && keybindingLabel(rule.chords, this.options.platform)
  }
  /** The single workbench key that would run this command in the indicated pane, regardless of current focus. */
  lookupWorkbench(id: CommandId, values: Partial<ContextKeys>): KeybindingLabel | undefined {
    const context = contextRecord(this.options.platform, values)
    const rule = this.rules.find(candidate => candidate.command === id && this.winningRule(this.table.get(candidate.chords[0]), context) === candidate)
    return rule && keybindingLabel(rule.chords, this.options.platform)
  }

  private winningRule(rules: readonly ResolvedRule[] | undefined, context: ContextKeys): ResolvedRule | undefined {
    return rules?.find(rule => commandAllowsWorkspace(rule.command, context.activeWorkspace) && (!rule.when || evaluateWhen(rule.when, context)))
  }

  /** Listens in `target`: the main window, and each popout window while it is open. */
  attach(target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>): Disposable {
    const keyDown = (event: Event) => {
      this.handleKeyDown(event as KeyboardEvent)
      // Now, not once it has bubbled: a dialog or a query's own prompt lets no key out.
      if (!this.options.surfaceSelectsAll?.()) this.claimSelectAll(event as KeyboardEvent)
    }
    const unclaimed = (event: Event) => this.claimSelectAll(event as KeyboardEvent)
    const keyUp = (event: Event) => this.handleKeyUp(event as KeyboardEvent)
    const reset = () => { this.pendingNativePrefix = undefined; this.pendingWorkbenchPrefix = undefined }
    // Monaco moves focus to its IME text area while it waits for a chord's second key; that is not leaving the editor.
    const focusOut = (event: Event) => {
      if (this.pendingWorkbenchPrefix?.menu === false || !this.options.editorContains?.((event as FocusEvent).relatedTarget)) reset()
    }
    target.addEventListener('keydown', keyDown, true)
    target.addEventListener('keydown', unclaimed)
    target.addEventListener('keyup', keyUp, true)
    target.addEventListener('focusout', focusOut, true)
    const blur = (event: Event) => {
      reset(); this.controlHeld = false
      try { this.options.blur?.((event as FocusEvent)?.view ?? undefined) } catch (error) { onUnexpectedError(error) }
    }
    target.addEventListener('blur', blur)
    const detach = () => {
      target.removeEventListener('keydown', keyDown, true)
      target.removeEventListener('keydown', unclaimed)
      target.removeEventListener('keyup', keyUp, true)
      target.removeEventListener('focusout', focusOut, true)
      target.removeEventListener('blur', blur)
      this.detachers.delete(detach)
    }
    this.detachers.add(detach)
    return { dispose: detach }
  }
  handleKeyDown(event: KeyDownEvent): void {
    try {
      if (event.key === 'Control' && !this.controlHeld) { this.controlHeld = true; this.controlPress++ }
      try { this.options.keyDown?.(event) } catch (error) { onUnexpectedError(error) }
      if (event.defaultPrevented) return
      const { platform, menus } = this.options
      // An open menu keeps its keys (Escape, arrows, Enter) even while a capture box is recording.
      if (this.captureState && !menus?.ownsKeyboard()) { this.captureKey(this.captureState, event); return }
      // Every press counts for a bare-Alt tap, even one the menus then consume (an Alt tap also leaves the menubar).
      menus?.noteKeyDown(event)
      const overMenu = !!menus?.ownsKeyboard(), tab = overMenu ? menus?.menuTab?.() : undefined
      if (overMenu && menus?.handleKeyDown(event) === 'consumed') { this.pendingWorkbenchPrefix = undefined; return }
      if (event.isComposing || event.keyCode === 229) { this.pendingWorkbenchPrefix = undefined; return }
      const chord = chordFromEvent(event, platform)
      // Monaco ends a chord on a dead key; modifier presses leave it waiting.
      if (!chord) { if (event.key === 'Dead') this.pendingNativePrefix = this.pendingWorkbenchPrefix = undefined; return }
      const now = this.options.now ?? Date.now, pending = this.pendingNativePrefix
      if (overMenu && this.prefixes.has(chord) && (tab !== undefined || this.options.editorHasTextFocus())) {
        event.preventDefault()
        event.stopPropagation()
        this.pendingNativePrefix = undefined
        this.pendingWorkbenchPrefix = { chord, at: now(), menu: true, ...(tab === undefined ? {} : { tab }) }
        return
      }
      if (this.pendingWorkbenchPrefix && this.finishWorkbenchChord(this.pendingWorkbenchPrefix, chord, event, now())) return
      if (pending !== undefined) {
        this.pendingNativePrefix = undefined
        // Monaco owns the key after its chord prefix, until it stops waiting.
        if (now() - pending <= nativeChordTimeout) return
      }
      if (this.prefixes.has(chord) && this.options.editorHasTextFocus()) { this.pendingNativePrefix = now(); return }
      if (menus?.handleAccessKey(chord, event)) return
      const found = this.match(chord)
      if (!found?.rule && this.prefixes.has(chord) && !this.options.modalOpen() && this.groupRule(chord)) {
        event.preventDefault()
        event.stopPropagation()
        this.pendingWorkbenchPrefix = { chord, at: now(), menu: false }
        return
      }
      if (!found) return
      const { rule, context, workspace } = found
      if (!rule) {
        if (this.macKeyEquivalents.has(chord)) { event.preventDefault(); event.stopPropagation() }
        return
      }
      // Consumed even when the command is unavailable: the key must not fall through to the editor or the menu.
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat && !rule.allowRepeat) return
      const baseArgs = this.options.keyArgs?.(rule.command)
      this.run(rule.command, context, workspace, event.repeat ? { ...baseArgs, repeat: true } : baseArgs)
    } catch (error) { onUnexpectedError(error) }
  }
  private run(command: CommandId, context: ContextKeys, workspace: WorkspaceId, baseArgs: CommandArgs | undefined): void {
    const args = workspace === context.activeWorkspace
      ? baseArgs
      : { ...baseArgs, state: { ...baseArgs?.state, activeWorkspace: workspace } }
    void this.options.commands.execute(command, args, 'keybinding')
  }
  private groupRule(first: string, second?: string, { context, workspace } = this.scope()): ResolvedRule | undefined {
    const candidates = this.groupRules.filter(({ chords }) => chords[0] === first && (second === undefined || chords[1] === second))
    return this.winningRule(candidates, workspace === context.activeWorkspace ? context : { ...context, activeWorkspace: workspace })
  }
  /** Return false for an unmatched or late second key so it keeps its ordinary binding. */
  private finishWorkbenchChord(prefix: NonNullable<KeybindingService['pendingWorkbenchPrefix']>, chord: string, event: KeyDownEvent, now: number): boolean {
    // Ctrl+K still held down.
    if (event.repeat && chord === prefix.chord) { event.preventDefault(); event.stopPropagation(); return true }
    this.pendingWorkbenchPrefix = undefined
    if (now - prefix.at > nativeChordTimeout || this.options.modalOpen()) return false
    const { context, workspace } = this.scope()
    const menuRule = prefix.menu && this.rules.find(({ command, chords }) =>
      chords.length === 2 && chords[0] === prefix.chord && chords[1] === chord
      && (context.editorTextFocus || (prefix.tab !== undefined && actsOnTab(command)))
      && commandAllowsWorkspace(command, workspace))
    const rule = menuRule || this.groupRule(prefix.chord, chord, { context, workspace })
    if (!rule) return false
    event.preventDefault()
    event.stopPropagation()
    const args = prefix.tab !== undefined && actsOnTab(rule.command) ? { tabId: prefix.tab } : this.options.keyArgs?.(rule.command)
    this.run(rule.command, context, workspace, args)
    return true
  }
  /** The workbench command `event` runs with the focus where it is now, if any. */
  commandFor(event: KeyEventLike): CommandId | undefined {
    const chord = chordFromEvent(event, this.options.platform)
    return chord ? this.match(chord)?.rule?.command : undefined
  }
  /** The rule `chord` runs here and now, with what it was matched in; undefined when the key is not the workbench's to take. */
  private match(chord: string): { readonly rule: ResolvedRule | undefined; readonly context: ContextKeys; readonly workspace: WorkspaceId } | undefined {
    let rules = this.table.get(chord)
    // Dialogs own their keys, so the key is not consumed, unless a rule is marked to work over them.
    if (rules && this.options.modalOpen()) rules = rules.filter(rule => rule.modal)
    if (!rules?.length) return undefined
    const { context, workspace } = this.scope()
    const scopedContext = workspace === context.activeWorkspace ? context : { ...context, activeWorkspace: workspace }
    return { rule: this.winningRule(rules, scopedContext), context, workspace }
  }
  private scope(): { readonly context: ContextKeys; readonly workspace: WorkspaceId } {
    const context = this.options.context.get()
    return { context, workspace: this.options.workspace?.() ?? context.activeWorkspace }
  }
  /** Takes the browser's Select All, where it would highlight the whole page, unless a rule or a handler took its key. */
  claimSelectAll(event: KeyDownEvent): void {
    try {
      const { platform, browserSelectsAll, commands, menus } = this.options
      if (event.defaultPrevented || event.isComposing || !browserSelectsAll) return
      const chord = chordFromEvent(event, platform)
      if (!chord || !this.rules.some(rule => rule.command === 'edit.selectAll' && rule.native && rule.chords.length === 1 && rule.chords[0] === chord)) return
      if (browserSelectsAll()) return
      event.preventDefault()
      if (!event.repeat && !menus?.ownsKeyboard()) void commands.execute('edit.selectAll', undefined, 'keybinding')
    } catch (error) { onUnexpectedError(error) }
  }
  private captureKey(state: CaptureState, event: KeyDownEvent): void {
    const { platform } = this.options
    if (event.isComposing || event.keyCode === 229) return
    const chord = chordFromEvent(event, platform)
    const forget = () => { if (state.prefix) { state.prefix = undefined; state.options.onPrefixCancel?.() } }
    // Tab and Shift+Tab move focus out of the box (and forget a prefix); every other chord is the box's.
    if (chord === 'tab' || chord === 'shift+tab') { forget(); return }
    if (!chord) { if (event.key === 'Dead') forget(); return }
    event.preventDefault()
    event.stopPropagation()
    if (event.repeat) return
    const now = (this.options.now ?? Date.now)(), prefix = state.prefix
    if (prefix && now - prefix.at <= nativeChordTimeout) { state.prefix = undefined; state.onChord(`${prefix.chord} ${chord}`, event); return }
    // A prefix older than Monaco's chord timeout is forgotten first, so the box stops showing it.
    forget()
    if (chord === captureChordPrefix(platform)) { state.prefix = { chord, at: now }; state.options.onPrefix?.(chord, event); return }
    state.onChord(chord, event)
  }
  handleKeyUp(event: KeyDownEvent): void {
    if (!event.ctrlKey) this.controlHeld = false
    // While a capture box records, a bare Alt release is part of a chord, not a tap that focuses the menubar.
    if (!this.captureState || this.options.menus?.ownsKeyboard()) try { this.options.menus?.handleKeyUp(event) } catch (error) { onUnexpectedError(error) }
    try { this.options.keyUp?.(event) } catch (error) { onUnexpectedError(error) }
  }
  dispose(): void {
    this.captureState = undefined
    for (const detach of [...this.detachers]) detach()
  }
}
