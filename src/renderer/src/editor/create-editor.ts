import type { editor, IRange } from 'monaco-editor'
import type { Workbench } from '../core/workbench'
import type { Disposable } from '../core/types'
import { observeResize } from '../core/windows'
import type { MonacoEditorOptions } from '../services/editor-options'
import { editorFontFamily } from '../fonts'
import { bindExplorerDrop } from '../explorer/drop'
import { bindPeekCardKey } from '../languages/EditorPeekService'
import { trackOverflowWidgets } from './overflow-widgets'
import { hideContentHover } from './content-hover'
import { placeFunctionHelp } from './function-help'
import { isQueryHintHit, queryHintViews } from './query-hint-target'

/** A query editor: an editor group's Monaco instance, with Tools › Options applied and Object Explorer drops bound. */
export interface QueryEditorInstance extends Disposable { readonly instance: editor.IStandaloneCodeEditor; contains(target: Node | null): boolean; setVisible(visible: boolean): void }

/**
 * What sets a query editor that only shows text (Peek's definition) apart from an editor group's: everything else (Tools ›
 * Options, the font, Find, the `varia` theme) is the same.
 */
export interface QueryEditorUse {
  /**
   * Read-only, with the words Monaco shows when the user tries to type: no Object Explorer drops, and Tab moves focus, as in
   * any read-only field, so a dialog's focus loop still works.
   */
  readonly readOnly?: { readonly message: string }
  /** A card's editor: less padding and no indicator margin (bookmarks live only in query documents). */
  readonly compact?: boolean
  /** The accessible name of the editor's text. */
  readonly ariaLabel?: string
  /** A Monaco context key set on this editor alone, so Monaco keybindings (Varia's chord bridge) can leave it out. */
  readonly contextKey?: string
  /** Whether its body-level widget host hides with the Query editor pane (default); Peek's card floats outside every pane. */
  readonly inEditorPane?: boolean
  /** An attribute set on that widget host, so its owner can tell a press on the editor's widgets from one outside it. */
  readonly widgetHostAttribute?: string
  /** Whether Ctrl/⌘+click opens a definition Peek tab (default true; false for non-SQL viewers like Cell Preview). */
  readonly definitionLinks?: boolean
  /** Whether Find keeps the text it finds clear of its box (default false): in a small viewer it would cover the text it finds. */
  readonly findAboveText?: boolean
}

/** Safe query-editor defaults before Tools › Options (also keeps partial test doubles on the SSMS defaults). */
const defaultEditorOptions: editor.IStandaloneEditorConstructionOptions = {
  fontLigatures: false,
  mouseWheelZoom: true,
  minimap: { enabled: false },
  scrollBeyondLastLine: false,
  find: { autoFindInSelection: 'multiline', seedSearchStringFromSelection: 'selection', loop: true, addExtraSpaceOnTop: false },
  wordBasedSuggestions: 'off',
  acceptSuggestionOnEnter: 'smart'
}

/** Compact cards (Peek, Agent Job Steps) omit chrome that crowds short or narrow editors. */
const compactEditorOptions = (options: MonacoEditorOptions): MonacoEditorOptions => ({
  ...options,
  minimap: { ...options.minimap, enabled: false },
  stickyScroll: { ...options.stickyScroll, enabled: false },
  scrollBeyondLastLine: false,
  rulers: []
})

/**
 * Creates a query editor in `container`. Each editor group has one, which shows the group's active text document; Peek has
 * one per card or tab, read-only (`use`).
 */
export function createQueryEditor(workbench: Pick<Workbench, 'monaco' | 'editorOptions' | 'panes'> & Partial<Pick<Workbench, 'gestures' | 'commands' | 'editorPeek' | 'editorSelections' | 'statementPreview' | 'queryHints' | 'sqlFormatting' | 'documents' | 'bookmarks'>>, container: HTMLElement, use: QueryEditorUse = {}): QueryEditorInstance {
  const readOnly = use.readOnly
  const transform = use.compact ? compactEditorOptions : undefined
  const initialOptions = workbench.editorOptions.monacoOptions(), top = use.compact ? 4 : 16
  // Dockview clips panel contents and creates stacking contexts. Keep Monaco's widgets in the document that
  // owns this editor, outside those ancestors; fixed positioning lets Monaco constrain them to the window's edges.
  const overflow = container.ownerDocument.createElement('div')
  overflow.className = 'monaco-editor editor-overflow-widgets'
  container.ownerDocument.body.appendChild(overflow)
  const untrack = trackOverflowWidgets(container, overflow)
  const instance = workbench.monaco.editor.create(container, {
    ...defaultEditorOptions,
    model: null,
    theme: 'varia',
    overflowWidgetsDomNode: overflow,
    fixedOverflowWidgets: true,
    // Tools › Options: General, Transact-SQL, Fonts and Colors, and Monaco Advanced. Indentation is the model's.
    ...(transform ? transform(initialOptions) : initialOptions),
    fontFamily: editorFontFamily,
    automaticLayout: true,
    padding: { top },
    // SSMS's indicator margin: bookmarks show there.
    glyphMargin: !use.compact,
    // SSMS's Comment Selection writes --SELECT, with no space, and leaves empty lines alone.
    comments: { insertSpace: false, ignoreEmptyLines: true },
    // The workbench's editor menu (MenuService) replaces Monaco's; right-click still moves the caret first.
    contextmenu: false,
    // A middle-drag selects a column on Linux too, as elsewhere. Not a paste guard (standalone Monaco has no selection
    // clipboard): core/primary-selection.ts keeps Linux's PRIMARY selection out.
    selectionClipboard: false,
    // OVR (the Insert key) shows a block caret, as Visual Studio does.
    overtypeCursorStyle: 'block',
    ...readOnly ? { readOnly: true, readOnlyMessage: { value: readOnly.message }, tabFocusMode: true } : {},
    ...use.ariaLabel ? { ariaLabel: use.ariaLabel } : {}
  })
  overflow.setAttribute('data-query-editor-id', instance.getId())
  const functionHelp = readOnly ? undefined : placeFunctionHelp(instance, overflow)
  const findRoom = use.findAboveText ? makeFindRoom(workbench.monaco, instance, top) : makeMatchFindRoom(workbench.monaco, instance, top)
  if (use.widgetHostAttribute) overflow.setAttribute(use.widgetHostAttribute, '')
  const options = workbench.editorOptions.bindEditor(instance, transform)
  // The external host needs Monaco's current theme/high-contrast classes too, including after a new model replaces
  // its view. Observe just that view's class attribute, never the editor's changing text DOM.
  const Observer = container.ownerDocument.defaultView?.MutationObserver ?? MutationObserver
  const classes = new Observer(() => syncClasses())
  const syncClasses = () => { overflow.className = `${instance.getDomNode()?.className ?? 'monaco-editor'} editor-overflow-widgets` }
  const watchClasses = () => {
    classes.disconnect()
    const view = instance.getDomNode()
    if (view) classes.observe(view, { attributes: true, attributeFilter: ['class'] })
    syncClasses()
  }
  const model = instance.onDidChangeModel(watchClasses)
  watchClasses()
  const revealTop = !readOnly && !use.compact ? keepFirstLinePadding(instance) : undefined
  // Closing or tabbing away from the outer Query Editor keeps its inner groups mounted. The body-level host must
  // follow that pane too, since it no longer inherits the editor container's visibility.
  let visible = true
  const inMainDocument = typeof document === 'undefined' || container.ownerDocument === document
  const syncVisibility = () => {
    overflow.hidden = !visible || (use.inEditorPane !== false && inMainDocument && !workbench.panes.getSnapshot().editor)
    if (overflow.hidden) queryHintViews.get(instance)?.dispose()
  }
  const visibility = use.inEditorPane !== false && inMainDocument ? workbench.panes.subscribe(syncVisibility) : undefined
  syncVisibility()
  // Object Explorer rows dropped on the editor insert their names, where it takes text.
  const drop = readOnly ? undefined : bindExplorerDrop(instance)
  if (use.contextKey) instance.createContextKey(use.contextKey, true)
  const definition = use.definitionLinks === false
    ? (() => { instance.getContribution<Disposable>(monacoDefinitionLink)?.dispose(); return { dispose() {} } })()
    : bindDefinitionPointer(workbench, instance, !use.contextKey)
  // An open Peek card (or Alt+F12 looking one up here) makes Escape in this editor close it. Not in Peek's own editor: it is
  // inside the card, whose Esc closes it and puts focus back where the peek came from.
  const card = workbench.editorPeek && !use.contextKey ? bindPeekCardKey(instance, workbench.editorPeek) : undefined
  const bookmarks = !readOnly && !use.compact ? workbench.bookmarks?.bindEditor(instance) : undefined
  const preview = workbench.statementPreview && !readOnly && !use.contextKey ? workbench.statementPreview.bindEditor(instance) : undefined
  const selections = !readOnly && !use.contextKey ? workbench.editorSelections?.bindEditor(instance) : undefined
  const hints = !use.contextKey && !use.compact ? workbench.queryHints?.bindEditor(instance) : undefined
  hints?.setVisible(visible)
  const pasteFormat = workbench.sqlFormatting && !readOnly && !use.contextKey
    ? workbench.sqlFormatting.bindEditor(instance, currentModel =>
      workbench.documents?.getSnapshot().documents.find(doc =>
        workbench.documents?.ownsModel
          ? workbench.documents.ownsModel(doc.id, currentModel)
          : workbench.documents?.getModel(doc.id) === currentModel
      ))
    : undefined
  return { instance, contains: target => container.contains(target) || overflow.contains(target), setVisible: value => { visible = value; syncVisibility(); hints?.setVisible(value) },
    dispose: () => { visibility?.(); hints?.dispose(); functionHelp?.dispose(); findRoom?.dispose(); pasteFormat?.dispose(); bookmarks?.dispose(); preview?.dispose(); selections?.dispose(); card?.dispose(); definition.dispose(); drop?.dispose(); options.dispose(); revealTop?.dispose(); model.dispose(); classes.disconnect(); instance.dispose(); untrack(); overflow.remove() } }
}

// Monaco reveals only the text. Watch its cursor commands, since scrolling away from a caret at the
// start and pressing Ctrl+Home again has no cursor-change event. Leave ordinary scrolling alone.
function keepFirstLinePadding(instance: editor.IStandaloneCodeEditor): Disposable | undefined {
  const commands = (instance as editor.IStandaloneCodeEditor & {
    _commandService?: { onDidExecuteCommand(listener: (event: { commandId: string }) => void): Disposable }
  })._commandService
  return commands?.onDidExecuteCommand(({ commandId }) => {
    if (!commandId.startsWith('cursor') || !instance.hasTextFocus() || !instance.getScrollTop()) return
    const selections = instance.getSelections()
    if (selections?.length !== 1 || selections[0].positionLineNumber !== 1) return
    // A wrapped first line may continue far below the first visible row.
    if (instance.getTopForPosition(1, selections[0].positionColumn) === instance.getTopForLineNumber(1)) instance.setScrollTop(0)
  })
}

/** The height of Monaco's Find box without and with Replace. */
const findBoxHeight = 33, findReplaceBoxHeight = 62, findClearGap = 6, findFallbackWidth = 450

interface FindStateLike {
  readonly isRevealed: boolean
  readonly isReplaceRevealed: boolean
  readonly searchString: string
  readonly isRegex: boolean
  readonly matchCase: boolean
  readonly wholeWord: boolean
  readonly matchesCount: number
  onFindReplaceStateChange(listener: (event: { readonly isRevealed: boolean; readonly isReplaceRevealed?: boolean }) => void): Disposable
}

/**
 * Keeps the text clear of Find's box while it is open. Padding moves the first lines below the box. Further down it lies
 * over the top lines of the view, which Monaco takes for visible: Find's reveal is wrapped, so a match there (or out of
 * view) goes to the middle of the room under the box. Monaco's own addExtraSpaceOnTop scrolls past the room it makes.
 */
function makeFindRoom(monaco: Workbench['monaco'], instance: editor.IStandaloneCodeEditor, top: number): Disposable | undefined {
  const state = instance.getContribution<Disposable & { getState?(): FindStateLike }>('editor.contrib.findController')?.getState?.()
  if (!state || typeof state.onFindReplaceStateChange !== 'function') return undefined
  const covered = top + findBoxHeight
  const reveal = instance.revealRangeInCenterIfOutsideViewport
  instance.revealRangeInCenterIfOutsideViewport = (range, scrollType) => {
    if (state.isRevealed) {
      // A smooth scroll still running would carry a match that is clear now under the box. It stops here, so the match is
      // measured, by Monaco too, where the view stays.
      if (instance.hasPendingScrollAnimation()) instance.setScrollTop(instance.getScrollTop(), monaco.editor.ScrollType.Immediate)
      const { height, contentWidth, horizontalScrollbarHeight } = instance.getLayoutInfo(), line = instance.getOption(monaco.editor.EditorOption.lineHeight)
      const lowest = height - (instance.getScrollWidth() > contentWidth ? horizontalScrollbarHeight : 0) - line
      const matchTop = instance.getTopForPosition(range.startLineNumber, range.startColumn), offset = matchTop - instance.getScrollTop()
      // In a view too short for both, the match goes as low as it can.
      if (offset < covered || offset > lowest) instance.setScrollTop(matchTop - Math.min(lowest, Math.max(covered, (covered + lowest) / 2)), scrollType)
    }
    // Then Monaco's own, for the match's column.
    reveal.call(instance, range, scrollType)
  }
  const sub = state.onFindReplaceStateChange(event => {
    if (event.isRevealed) instance.updateOptions({ padding: { top: state.isRevealed ? covered : top } })
  })
  return { dispose: () => { instance.revealRangeInCenterIfOutsideViewport = reveal; sub.dispose() } }
}

/**
 * For query editors: leaves the text still while Find is open, and moves it only when the current match lies under the Find box.
 * A match that cannot scroll clear of the box (the first lines) gets extra top padding: `room`. `place` alone decides, after
 * everything that can change the answer. It takes the room back when Find closes, when another model shows, and otherwise only
 * where the text can stay still.
 */
export function makeMatchFindRoom(monaco: Workbench['monaco'], instance: editor.IStandaloneCodeEditor, top: number): Disposable | undefined {
  const state = instance.getContribution<Disposable & { getState?(): FindStateLike }>('editor.contrib.findController')?.getState?.()
  if (!state || typeof state.onFindReplaceStateChange !== 'function') return undefined
  const { ScrollType, EditorOption } = monaco.editor
  let paddingTop = top
  const pad = (next: number) => {
    if (next === paddingTop) return
    paddingTop = next
    instance.updateOptions({ padding: { top: next } })
  }
  const setRoom = (next: number) => {
    const scrollTop = instance.getScrollTop(), change = next - paddingTop
    pad(next)
    // The padding is above the lines a scrolled view shows, so they stay where they are.
    if (change && scrollTop > 0) instance.setScrollTop(Math.max(0, scrollTop + change), ScrollType.Immediate)
  }
  /** The box in the editor's coordinates. Monaco sizes it after telling that Find opened, so it is measured later (`placeLater`). */
  const findBox = () => {
    const editorRect = instance.getDomNode()?.getBoundingClientRect(), width = editorRect?.width || instance.getLayoutInfo().width
    const widget = instance.getDomNode()?.querySelector<HTMLElement>('.find-widget')?.getBoundingClientRect()
    const height = Math.ceil(widget?.height || (state.isReplaceRevealed ? findReplaceBoxHeight : findBoxHeight))
    return editorRect && widget?.width
      ? { left: widget.left - editorRect.left, right: widget.right - editorRect.left, height, clear: height + findClearGap }
      : { left: Math.max(0, width - findFallbackWidth), right: width, height, clear: height + findClearGap }
  }
  /** Brings a match out from under the box, and says whether it was there. */
  const uncover = (range: IRange, scrollType: editor.ScrollType): boolean => {
    const model = instance.getModel(), start = instance.getScrolledVisiblePosition({ lineNumber: range.startLineNumber, column: range.startColumn })
    const box = findBox()
    // A match out of view is not under the box, and Monaco gives no real x for a line it does not draw.
    if (!model || !start || start.top + start.height <= 0 || start.top >= box.height) return false
    const layout = instance.getLayoutInfo()
    // Only the row the match starts on counts: the rest of a match over several lines, or of a wrapped one, is below it.
    const endColumn = range.endLineNumber === range.startLineNumber ? range.endColumn : model.getLineMaxColumn(range.startLineNumber)
    const end = instance.getScrolledVisiblePosition({ lineNumber: range.startLineNumber, column: endColumn })
    const right = end && end.top === start.top ? end.left : layout.contentLeft + layout.contentWidth
    if (Math.max(start.left + 1, right) <= box.left || start.left >= box.right) return false
    const matchTop = instance.getTopForPosition(range.startLineNumber, range.startColumn)
    if (matchTop >= box.clear) {
      const line = instance.getOption(EditorOption.lineHeight)
      const lowest = layout.height - (instance.getScrollWidth() > layout.contentWidth ? layout.horizontalScrollbarHeight : 0) - line
      instance.setScrollTop(Math.max(0, matchTop - Math.min(lowest, Math.max(box.clear, (box.clear + lowest) / 2))), scrollType)
      return true
    }
    setRoom(Math.max(paddingTop, box.clear))
    if (instance.getScrollTop() > 0) instance.setScrollTop(0, scrollType)
    return true
  }
  /** The selection, when it is a match. Find's own `currentMatch` is still the last session's when it opens again. */
  const selectedMatch = () => {
    const model = instance.getModel(), selection = instance.getSelection()
    if (!model || !selection || selection.isEmpty() || !state.searchString) return undefined
    const separators = state.wholeWord ? instance.getOption(EditorOption.wordSeparators) : null
    const found = model.findMatches(state.searchString, selection, state.isRegex, state.matchCase, separators, false, 1)[0]?.range
    return found && monaco.Range.equalsRange(found, selection) ? found : undefined
  }
  const place = (match: IRange | undefined, scrollType: editor.ScrollType, fresh = false) => {
    if (!state.isRevealed || fresh) setRoom(top)
    // The match a smooth scroll is still bringing in is measured by the reveal that started it.
    if (!state.isRevealed || instance.hasPendingScrollAnimation()) return
    if (match && uncover(match, scrollType)) return
    if (instance.getScrollTop() >= paddingTop - top) setRoom(top)
  }
  let queued = false, fresh = false, byFind = false, disposed = false, boxSize: Disposable | undefined, boxHeight = 0
  /** Whether the match's row starts above the editor's top edge. */
  const partlyAbove = (match: IRange) =>
    (instance.getScrolledVisiblePosition({ lineNumber: match.startLineNumber, column: match.startColumn })?.top ?? 0) < 0
  /** Places once more after this task, before the next paint: by then Monaco has laid out the box and a new model has its scroll position.
   *  `find` says that Find itself changed. After any other change, a match the user scrolled partly out of view stays there. */
  const placeLater = (find = false) => {
    byFind ||= find
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (disposed) return
      const widget = instance.getDomNode()?.querySelector('.find-widget')
      if (widget) {
        // A narrower editor narrows the box too: only another height is Find's own change.
        boxSize ??= observeResize(widget, () => placeLater(findBox().height !== boxHeight))
        boxHeight = findBox().height
      }
      const first = fresh, match = selectedMatch(), keep = !byFind && match && partlyAbove(match)
      fresh = byFind = false
      place(keep ? undefined : match, ScrollType.Immediate, first)
    })
  }
  const reveal = instance.revealRangeInCenterIfOutsideViewport
  instance.revealRangeInCenterIfOutsideViewport = (range, scrollType = ScrollType.Smooth) => {
    if (!state.isRevealed || !state.matchesCount) { reveal.call(instance, range, scrollType); return }
    // As in makeFindRoom: a smooth scroll still running would carry a match that is clear now under the box.
    if (instance.hasPendingScrollAnimation()) instance.setScrollTop(instance.getScrollTop(), ScrollType.Immediate)
    const line = instance.getOption(EditorOption.lineHeight), { clear } = findBox()
    const matchTop = instance.getTopForPosition(range.startLineNumber, range.startColumn), offset = matchTop - instance.getScrollTop()
    // Monaco leaves a match in view where it is and centers any other. Where that may end under the box, it moves at once, to
    // be measured where it stays.
    const mayRestUnderBox = matchTop < clear || (offset > -line && offset < clear) || (instance.getLayoutInfo().height - line) / 2 < clear
    reveal.call(instance, range, mayRestUnderBox ? ScrollType.Immediate : scrollType)
    place(range, scrollType)
  }
  // A document's saved scroll position counts the room it had when it was left, so it comes back to the same room, and `place`
  // decides again from there.
  const rooms = new WeakMap<editor.ITextModel, number>()
  let shown = instance.getModel()
  const subscriptions = [
    // Moving to another match reveals it, above.
    state.onFindReplaceStateChange(event => { if (event.isRevealed || event.isReplaceRevealed) placeLater(true) }),
    instance.onDidChangeModel(() => {
      if (shown) rooms.set(shown, paddingTop)
      shown = instance.getModel()
      pad((shown && rooms.get(shown)) ?? top)
      fresh = true
      placeLater()
    }),
    instance.onDidLayoutChange(() => { if (state.isRevealed) placeLater() })
  ]
  return { dispose: () => { disposed = true; instance.revealRangeInCenterIfOutsideViewport = reveal; boxSize?.dispose(); for (const one of subscriptions) one.dispose() } }
}

/** Monaco's Ctrl+hover definition link (`GotoDefinitionAtPositionEditorContribution.ID`). */
export const monacoDefinitionLink = 'editor.contrib.gotodefinitionatposition'

/**
 * The definition gestures (gestures.ts): a plain click on a name with `editor.goToDefinition`'s modifiers (Ctrl+click or
 * ⌘-click by default) opens it in a Peek tab once Monaco has put the caret there, and the pointer resting on a name with
 * `editor.peekHover`'s (Ctrl or ⌘) opens Peek's card beside it after the hover delay (`hover`; not in Peek's own editors,
 * whose card the new one would replace). A click with Monaco's multi-cursor key held (Tools › Options) stays Monaco's, even
 * when the gesture's own keys are held too, so adding a cursor never opens Peek.
 */
export function bindDefinitionPointer(workbench: Partial<Pick<Workbench, 'gestures' | 'commands' | 'monaco' | 'editorPeek'>>, instance: editor.IStandaloneCodeEditor, hover = true): Disposable {
  const { gestures, commands, monaco, editorPeek } = workbench
  // The hover contribution loads Monaco's own Ctrl+hover link (gotoSymbol), which would ask the definition provider for every
  // word the pointer crosses with Ctrl held, a catalog lookup each, and follow a click a second time. The pointer is Varia's.
  instance.getContribution<Disposable>(monacoDefinitionLink)?.dispose()
  if (!gestures || !commands || !monaco) return { dispose() {} }
  const up = instance.onMouseUp(event => {
    if (isQueryHintHit(instance, event.target)) { editorPeek?.cancelHover(); return }
    const pointer = event.event
    if (!pointer.leftButton || pointer.detail !== 1 || event.target.type !== monaco.editor.MouseTargetType.CONTENT_TEXT) return
    if (!gestures.matches('editor.goToDefinition', pointer.browserEvent)) return
    const cursor = instance.getOption(monaco.editor.EditorOption.multiCursorModifier)
    if (pointer.browserEvent[cursor]) return
    if (!instance.getSelection()?.isEmpty()) return
    editorPeek?.cancelHover()
    void commands.execute('edit.openPeekTab', undefined, 'keybinding')
  })
  if (!hover || !editorPeek) return up
  // Only a still pointer with the modifier held and no button down rests on a name; anything else forgets the hover.
  const move = instance.onMouseMove(event => {
    const model = instance.getModel(), position = event.target.position
    const onText = !!model && !!position && event.target.type === monaco.editor.MouseTargetType.CONTENT_TEXT && !isQueryHintHit(instance, event.target)
    // The card says more than Monaco's hover on the same name, so it stands alone. Monaco may hear of this move after this listener.
    if (onText && editorPeek.shows({ editor: instance, model, position })) queueMicrotask(() => hideContentHover(instance))
    if (!onText || event.event.browserEvent.buttons || !gestures.matches('editor.peekHover', event.event.browserEvent)) {
      editorPeek.cancelHover()
      return
    }
    editorPeek.hover({ editor: instance, model, position }, () => hideContentHover(instance))
  })
  const leave = instance.onMouseLeave(() => editorPeek.cancelHover())
  return { dispose: () => { up.dispose(); move.dispose(); leave.dispose() } }
}
