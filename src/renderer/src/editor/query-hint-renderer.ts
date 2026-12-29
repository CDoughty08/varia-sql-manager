import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { codiconClass } from '../../../shared/icons'
import { languageLimits } from '../../../shared/language-service'
import { minimumFontSize, spaceScale } from '../../../shared/theme/metrics'
import { editorHintAppearance, formatHint } from '../../../shared/theme/query-hints'
import type { Disposable } from '../core/types'
import { monoFontFamily } from '../fonts'
import { googleSqlLanguageId } from '../languages/googlesql'
import type { QuickInputService } from '../quickinput/QuickInputService'
import { hintColumn, hintOpacity, hintRows, inlineLabel, prepareHints, wrappedCells, type QueryHintAppearance, type QueryHintLabel } from './query-hint-layout'
import { hideContentHover } from './content-hover'
import { inlineHintSelector, queryHintTag, queryHintViews } from './query-hint-target'

export interface QueryHintView extends Disposable {
  readonly rendered: number
  readonly resting: boolean
  inspect(): boolean
  rest(): boolean
  retainSurface(): { surface: HintSurface, discard(): void } | undefined
}

export interface QueryHintOwner {
  activate?(index: number): void
  holdInspection?(): (() => void) | undefined
  current(): boolean
  subscribe(listener: () => void): () => void
  cancelHover(): void
}

const describe = (item: QueryHintLabel) => `Line ${item.line}, column ${item.column} · ${item.evidence}`
const pickerName = 'Inspect query hints'
let nextView = 0

// A caret move can replace actions without changing the injected text. Keep Monaco's
// decorations and the CSS that makes them visible together until the next paint.
function createSurface(editor: Monaco.editor.ICodeEditor, container: HTMLElement) {
  const page = container.ownerDocument
  const actions = page.createElement('div')
  actions.className = 'query-hint-actions'
  const widget = { getId: () => 'varia.queryHints', getDomNode: () => actions, getPosition: () => null }
  editor.addOverlayWidget(widget)
  const style = page.createElement('style')
  container.append(style)
  return {
    actions, widget, style, id: `query-hint-${++nextView}`, collection: editor.createDecorationsCollection(),
    inline: [] as Monaco.editor.IModelDeltaDecoration[], rules: ''
  }
}
type HintSurface = ReturnType<typeof createSurface>
const sameInjection = (a: Monaco.editor.IModelDeltaDecoration, b: Monaco.editor.IModelDeltaDecoration) =>
  a.range.startLineNumber === b.range.startLineNumber && a.range.startColumn === b.range.startColumn &&
  a.options.before?.inlineClassName === b.options.before?.inlineClassName &&
  a.options.after?.inlineClassName === b.options.after?.inlineClassName && a.options.after?.content === b.options.after?.content

// Monaco stores the rectangle in visual columns, including injected text. Its public
// selections omit both the virtual columns on short lines and the direction of travel.
interface ColumnSelection {
  readonly isReal: boolean
  readonly fromViewVisualColumn: number
  readonly toViewVisualColumn: number
}
interface ColumnSelectionView {
  getCursorColumnSelectData?(): ColumnSelection
  setCursorColumnSelectData?(data: ColumnSelection): void
  getPrimaryCursorState?(): { viewState: { selectionStart: Monaco.Range, position: Monaco.Position } }
  cursorConfig?: { visibleColumnFromColumn(view: ColumnSelectionView, position: Monaco.Position): number }
}
const columnView = (editor: Monaco.editor.ICodeEditor) =>
  (editor as Monaco.editor.ICodeEditor & { _getViewModel?(): ColumnSelectionView | null })._getViewModel?.()

function primaryColumns(view: ColumnSelectionView) {
  const cursor = view.getPrimaryCursorState?.().viewState
  if (!cursor || !view.cursorConfig) return
  return {
    from: view.cursorConfig.visibleColumnFromColumn(view, cursor.selectionStart.getStartPosition()),
    to: view.cursorConfig.visibleColumnFromColumn(view, cursor.position)
  }
}

/** One immutable presentation for this editor, model and revision. Retirement is final, even on undo or URI reuse. */
export function renderQueryHints(
  monaco: typeof Monaco, editor: Monaco.editor.ICodeEditor, quickInput: QuickInputService, owner: QueryHintOwner,
  items: readonly QueryHintLabel[], appearance: QueryHintAppearance, retained?: HintSurface
): QueryHintView | undefined {
  queryHintViews.get(editor)?.dispose()
  const model = editor.getModel(), container = editor.getContainerDomNode()
  const page = container.ownerDocument, win = page.defaultView
  if (!win || !model || model.isDisposed() || model.getValueLength() > languageLimits.documentCharacters || editor.inComposition) return
  const version = model.getVersionId()
  const hints = prepareHints(model, items)
  if (!hints.length || !owner.current() || !container.isConnected || page.hidden) return

  const surface = retained ?? createSurface(editor, container)
  const { collection, actions, widget, style, id } = surface
  let retaining = false
  const sameRevision = () => !model.isDisposed() && model.getVersionId() === version
  const setInlineHints = (decorations: Monaco.editor.IModelDeltaDecoration[], rules = '') => {
    if (collection.length === decorations.length && surface.inline.length === decorations.length &&
      surface.rules === rules && decorations.every((item, i) => sameInjection(item, surface.inline[i]))) return
    surface.inline = decorations
    surface.rules = rules
    if (!collection.length && !decorations.length) return
    // Changing injected text synchronously resets column selection in every view of the model.
    // Keep only active rectangles across this paint, never across an edit or model switch.
    const restore: (() => void)[] = []
    if (sameRevision()) {
      for (const instance of monaco.editor.getEditors()) {
        if (instance.getModel() !== model) continue
        const view = columnView(instance)
        const data = view?.getCursorColumnSelectData?.()
        if (!view || !data?.isReal) continue
        // Only the owning view displays these injections. Measure the change on the primary
        // row so removing a hint before the rectangle preserves the underlying SQL columns.
        const before = instance === editor && collection.length ? primaryColumns(view) : undefined
        restore.push(() => {
          if (columnView(instance) !== view) return
          const after = before && primaryColumns(view)
          view.setCursorColumnSelectData?.(before && after ? {
            ...data,
            fromViewVisualColumn: Math.max(0, data.fromViewVisualColumn + after.from - before.from),
            toViewVisualColumn: Math.max(0, data.toViewVisualColumn + after.to - before.to)
          } : data)
        })
      }
    }
    collection.set(decorations)
    if (sameRevision()) for (const resume of restore) resume()
  }
  // Only validated theme keys, hex colours and bounded numbers enter these rules.
  // The provider never supplies presentation data or CSS class names.
  const values = appearance.overrides ?? {
    'textEditor.queryHints.appearance.style': appearance.style,
    'textEditor.queryHints.appearance.fontSize': appearance.fontSize,
    'textEditor.queryHints.appearance.opacity': hintOpacity(appearance.opacity)
  }
  const styles = new Map<string, ReturnType<typeof editorHintAppearance>>()
  function styleOf(item: QueryHintLabel) {
    const kind = item.kind ?? (item.statement ? 'viewResults' : 'outputType')
    let resolved = styles.get(kind)
    if (!resolved) {
      resolved = editorHintAppearance(kind, values)
      styles.set(kind, resolved)
    }
    return resolved
  }
  const context = page.createElement('canvas').getContext('2d')
  let disposed = false, resting = false, rendered = 0
  let frame: number | undefined
  let picker: number | undefined
  let hover = new Map<string, string>()
  const focusKeys = new WeakMap<Element, QueryHintLabel | number>()
  const alive = () => !disposed && sameRevision() && editor.getModel() === model
    && !page.hidden && container.isConnected && container.ownerDocument === page
  const current = () => !resting && alive() && owner.current()
  const hidden = () => appearance.hideCaret ? editor.getPosition()?.lineNumber : undefined
  const activate = (item: QueryHintLabel) => {
    if (item.action === undefined || !current() || item.line === hidden()) return
    editor.focus()
    if (current()) owner.activate?.(item.action)
  }
  const inspect = (source: readonly QueryHintLabel[]) => {
    if (!current()) return false
    const omit = hidden()
    const eligible = source.filter(item => item.line !== omit)
    if (!eligible.length) return false
    editor.focus()
    if (!current()) return false
    const release = owner.holdInspection?.()
    quickInput.show({
      purpose: 'queryHints',
      ariaLabel: pickerName, title: pickerName, placeholder: 'Filter by label or source', noun: 'hints', sort: 'none',
      matchOnDescription: true,
      items: eligible.map((item, index) => ({ id: String(index), label: item.label, description: describe(item), item })),
      onDidAccept: ({ item }) => {
        if (!current() || item.line === hidden()) return
        if (item.action !== undefined) { activate(item); return }
        const position = { lineNumber: item.line, column: item.column }
        editor.setPosition(position)
        editor.revealPositionInCenterIfOutsideViewport(position)
        editor.focus()
      },
      onDidHide: reason => {
        picker = undefined
        // Accept closes this picker just before its chosen action opens the details.
        if (release && reason === 'accept') queueMicrotask(release)
        else release?.()
      }
    })
    picker = quickInput.getSnapshot().session
    return true
  }

  // Hovering injected text must never ask the SQL hover provider about the adjacent identifier.
  const guard = (event: MouseEvent) => {
    const node = (event.target as Element | null)?.closest?.<HTMLElement>(`${inlineHintSelector}, .query-hint-row`)
    if (!node) return
    owner.cancelHover()
    // Capturing the pointer here means the pinned Monaco controller cannot see the pointer leave
    // the preceding token. Cancel both its sticky-hover scheduler and its pending provider request.
    hideContentHover(editor)
    // A press on a label or a gap is Monaco's: it puts the caret at the text the hint belongs to, and handles Shift and drag.
    if (event.type === 'mousedown' || actions.contains(node)) return
    event.stopPropagation()
    if (appearance.hover) {
      const key = Array.from(node.classList).find(name => hover.has(name))
      if (key) node.title = hover.get(key)!
    }
  }

  const closePicker = () => {
    if (picker !== undefined && quickInput.getSnapshot().session === picker) quickInput.hide('blur')
  }
  function dispose() {
    if (disposed) return
    disposed = true
    if (frame !== undefined) win!.cancelAnimationFrame(frame)
    closePicker()
    queryHintViews.delete(editor)
    stop()
    for (const sub of listeners) sub.dispose()
    page.removeEventListener('visibilitychange', check)
    container.removeEventListener('mousemove', guard, true)
    container.removeEventListener('mousedown', guard, true)
    if (!retaining) discard()
    rendered = 0
  }
  function discard() {
    setInlineHints([])
    editor.removeOverlayWidget(widget)
    style.remove()
  }
  function retainSurface() {
    if (retaining || !(resting ? alive() : current())) return
    retaining = true
    return { surface, discard }
  }
  // The labels within the text keep their place, and follow scrolling and wrapping, until the owner has new ones. Nothing
  // can be opened or run from them meanwhile. With none in view there is nothing to keep in place.
  function rest() {
    if (!alive() || !collection.length) return false
    if (resting) return true
    resting = true
    closePicker()
    clearActions()
    return true
  }
  function clearActions() {
    const focused = page.activeElement && actions.contains(page.activeElement)
    actions.replaceChildren()
    if (focused) editor.focus()
  }
  const check = () => { if (!(resting ? alive() : current())) dispose() }
  const queue = () => {
    if (disposed || frame !== undefined) return
    frame = win.requestAnimationFrame(() => { frame = undefined; paint() })
  }
  // The view owns one immutable set of labels and model revision. Retain measurements
  // across scroll frames so editor alignment does not remeasure every offscreen hint.
  const inline = new Map<QueryHintLabel, { content: string, width: number, leading: number }>()
  const offsets = new Map<number, number>()
  const remeasure = () => {
    inline.clear()
    offsets.clear()
    queue()
  }
  const listeners = [
    editor.onWillChangeModel(dispose), editor.onDidChangeModelContent(dispose), editor.onDidChangeModelLanguage(dispose),
    editor.onDidDispose(dispose), model.onWillDispose(dispose), editor.onDidCompositionStart(dispose),
    editor.onDidChangeHiddenAreas(queue), editor.onDidLayoutChange(queue), editor.onDidChangeConfiguration(remeasure),
    editor.onDidChangeModelOptions(remeasure),
    editor.onDidScrollChange(e => { if (e.scrollTopChanged || e.scrollLeftChanged) queue() })
  ]
  if (appearance.hideCaret) listeners.push(editor.onDidChangeCursorPosition(queue))
  // The native selection runs under injected text. Mask only the covered anchors,
  // including their alignment space, without replacing decorations during a drag.
  function syncSelection(decorations = surface.inline, rules = surface.rules) {
    const ranges = editor.getSelections()?.filter(range => !range.isEmpty()).sort(monaco.Range.compareRangesUsingStarts) ?? []
    const selected: string[] = []
    let at = 0
    for (let i = 0; i < decorations.length && at < ranges.length; i++) {
      const { startLineNumber: lineNumber, startColumn: column } = decorations[i].range
      const anchor = { lineNumber, column }
      while (at < ranges.length && monaco.Position.isBeforeOrEqual(ranges[at].getEndPosition(), anchor)) at++
      if (ranges[at]?.containsPosition(anchor)) selected.push(`.${id}-${i}::before`)
    }
    const next = selected.length ? rules + `\n${selected.join(', ')} { content: ""; }` : rules
    if (style.textContent !== next) style.textContent = next
  }
  let deferredInline = false
  // Monaco calculates the very first row from the current visual columns. An
  // injection on just one of the rows would put the new cursor on different SQL.
  // Observe the native chord before Monaco runs it, without consuming the key.
  listeners.push(editor.onKeyDown(({ browserEvent: event }) => {
    if (!event.shiftKey || !event.altKey || !(event.ctrlKey || event.metaKey) || event.isComposing ||
      !/^(Arrow(Up|Down|Left|Right)|Page(Up|Down))$/.test(event.key) || !collection.length) return
    const selection = editor.getSelection()
    if (!selection) return
    const extra = event.key === 'ArrowRight' ? 1 : 0
    const rectangle = columnView(editor)?.getCursorColumnSelectData?.()
    const right = Math.max(editor.getVisibleColumnFromPosition(selection.getSelectionStart()) - 1,
      editor.getVisibleColumnFromPosition(selection.getPosition()) - 1 + extra,
      rectangle?.isReal ? Math.max(rectangle.fromViewVisualColumn, rectangle.toViewVisualColumn + extra) : -1)
    if (surface.inline.some(({ range }) => editor.getVisibleColumnFromPosition({
      lineNumber: range.startLineNumber, column: range.startColumn
    }) - 1 <= right)) {
      paint(right)
      queue()
    }
  }))
  listeners.push(editor.onDidChangeCursorSelection(event => {
    syncSelection()
    if (deferredInline && !event.secondarySelections.length) queue()
  }))
  page.addEventListener('visibilitychange', check)
  container.addEventListener('mousemove', guard, true)
  container.addEventListener('mousedown', guard, true)
  const stop = owner.subscribe(check)

  function paint(beforeSelection = -1) {
    if (!(resting ? alive() : current())) { dispose(); return }
    const { contentLeft, contentWidth, verticalScrollbarWidth, height, horizontalScrollbarHeight } = editor.getLayoutInfo()
    const width = contentWidth - verticalScrollbarWidth
    const { spaceWidth, lineHeight, typicalFullwidthCharacterWidth, typicalHalfwidthCharacterWidth } = editor.getOption(monaco.editor.EditorOption.fontInfo)
    const wide = Math.max(2, Math.ceil(typicalFullwidthCharacterWidth / typicalHalfwidthCharacterWidth))
    const tabSize = model!.getOptions().tabSize
    const size = Math.max(minimumFontSize, Math.min(appearance.fontSize, lineHeight))
    const wrappingColumn = editor.getOption(monaco.editor.EditorOption.wrappingInfo).wrappingColumn
    let measuring = 0
    const measure = (value: string, px = size) => {
      if (context && measuring !== px) {
        context.font = `${px}px ${monoFontFamily}`
        measuring = px
      }
      return context?.measureText(value).width ?? value.length * spaceWidth
    }
    const fitSize = (px: number) => Math.max(minimumFontSize, Math.min(px, lineHeight))
    // Measure and draw the identical, clipped text at each label's own font size.
    function contentFor(item: QueryHintLabel) {
      const cached = inline.get(item)
      if (cached) return cached
      const look = styleOf(item), px = fitSize(look.fontSize)
      const clipped = inlineLabel(item.label, appearance, value => measure(value, px), look.style)
      const tail = look.style === 'softFill' ? '\u00a0' : ''
      const content = clipped ? '\u00a0' + clipped.replaceAll(' ', '\u00a0') + tail : ''
      const result = { content, width: measure(content, px), leading: measure('\u00a0', px) }
      inline.set(item, result)
      return result
    }
    const labelCells = (content: string, width: number) =>
      Math.max(wrappedCells(content, tabSize, wide), Math.ceil(width / spaceWidth))
    // A retained label earlier on the same line is still part of Monaco's measured
    // offsets. It is about to disappear, so use the SQL column for that row.
    const firstInjection = new Map<number, number>()
    for (const { range } of surface.inline) {
      if (!firstInjection.has(range.startLineNumber)) firstInjection.set(range.startLineNumber, range.startColumn)
    }
    const hashComments = model!.getLanguageId() === googleSqlLanguageId
    const rows = hintRows(hints, appearance, {
      ranges: editor.getVisibleRanges(), width, spaceWidth, wrappingColumn, hiddenLine: hidden(),
      text: line => model!.getLineContent(line),
      offset: (lineNumber, column, visible) => {
        // Only single-anchor lines qualify. Prefer measured offsets even once the row scrolls away.
        const actual = visible && (firstInjection.get(lineNumber) ?? Infinity) >= column
          ? editor.getOffsetForColumn(lineNumber, column) : -1
        const x = actual > 0 || actual === 0 && column === 1 ? actual : offsets.get(lineNumber) ??
          (editor.getVisibleColumnFromPosition({ lineNumber, column }) - 1) * spaceWidth
        offsets.set(lineNumber, x)
        return x
      },
      labelWidth: item => contentFor(item).width, leadingWidth: item => contentFor(item).leading,
      wrapRoom: (text, column, labels) => {
        // Include trailing comments and later tab stops. Even a thin spacer adds an
        // injected character, so allow padding only in whole cells left on this line.
        let cells = wrappingColumn - wrappedCells(text, tabSize, wide)
        const tab = text.lastIndexOf('\t') >= column - 1 ? tabSize - 1 : 0
        for (const item of labels) {
          const { content, width } = contentFor(item)
          cells -= labelCells(content, width) + tab
        }
        // An open label can need a separator before an adjacent comment.
        if (/\S/.test(text.charAt(column - 1))) cells -= Math.ceil(contentFor(labels.at(-1)!).leading / spaceWidth)
        return cells * spaceWidth
      },
      hashComments
    })
    const decorations: Monaco.editor.IModelDeltaDecoration[] = []
    const rectangle = columnView(editor)?.getCursorColumnSelectData?.()
    const right = rectangle?.isReal ? Math.max(beforeSelection, rectangle.fromViewVisualColumn, rectangle.toViewVisualColumn) : beforeSelection
    deferredInline = false
    const css: string[] = []
    const slots = new Set<string>()
    const painted = new Map<ReturnType<typeof styleOf>, string>()
    function inlineClass(look: ReturnType<typeof styleOf>, px: number) {
      const existing = painted.get(look)
      if (existing) return existing
      const name = `${id}-ink-${painted.size}`
      painted.set(look, name)
      css.push(`.monaco-editor .${name}.query-hint-inline { display: inline-block; font-size: ${px}px; color: ${look.color}; --hint-fill: ${look.background}; }`)
      return name
    }
    hover = new Map()
    for (const row of rows) {
      const line = row.line, text = model!.getLineContent(line)
      // A projection on a wrapping line may only spend the remaining cells. Avoid creating new visual lines.
      let cells = wrappingColumn < 0 ? Infinity : wrappingColumn - wrappedCells(text, tabSize, wide)
      const lastTab = wrappingColumn < 0 ? -1 : text.lastIndexOf('\t')
      // In compact SQL like SELECT 1,--n or SELECT 1 AS [n]UNION, leave space after an open
      // label. Only the last label drawn at that anchor needs it, even when others overflow.
      const separators = new Map<number, { after: { content: string }, cells: number }>()
      let gap = row.gap
      for (const [index, item] of row.labels.entries()) {
        const column = hintColumn(text, item, hashComments)
        // Uneven injections before a rectangle would move different rows by different
        // amounts on the next arrow key. Keep that space clear until the gesture ends.
        if (right >= 0 && editor.getVisibleColumnFromPosition({ lineNumber: line, column }) - 1 <= right) {
          deferredInline = true
          continue
        }
        const look = styleOf(item), px = fitSize(look.fontSize)
        const { content, width: hintWidth } = contentFor(item)
        if (!content) { row.overflow.push(item); continue }
        const previous = separators.get(column)
        const separate = (look.style === 'plain' || look.style === 'middleDot') &&
          (column !== item.column ? /\S/.test(text.charAt(column - 1))
            : /^[\p{ID_Continue}@#$]/u.test(text.slice(column - 1, column + 1)))
        const shown = separate ? content + '\u00a0' : content
        let reserved = 0
        if (wrappingColumn >= 0) {
          // Monaco wraps injected text at the editor font's cell widths. A later tab can advance to the next stop.
          const tab = lastTab >= column - 1 ? tabSize - 1 : 0
          const cost = labelCells(content, hintWidth) + tab
          if (separate) reserved = labelCells(shown, measure(shown, px)) + tab - cost
          const needed = cost + reserved - (previous?.cells ?? 0)
          if (needed > cells) { row.overflow.push(item); continue }
          cells -= needed
        }
        const key = `${id}-${decorations.length}`, slot = `${id}-slot-${index}`
        slots.add(slot)
        // An independent spacer leaves the original caret at the left edge, even when remeasuring after scroll.
        const tag = { cursorStops: monaco.editor.InjectedTextCursorStops.None, attachedData: queryHintTag, inlineClassNameAffectsLetterSpacing: true }
        if (gap) css.push(`.monaco-editor .${key}.query-hint-gap { display: inline-block; width: ${gap}px; }`)
        if (row.spaces[index]) css.push(`.monaco-editor .${key}.query-hint-inline { --hint-margin: ${row.spaces[index]}px; }`)
        hover.set(key, `${item.label} · ${describe(item)}`)
        // A following label supplies its own leading space. Leave the cached measurement intact.
        if (previous) {
          previous.after.content = previous.after.content.slice(0, -1)
          separators.delete(column)
        }
        const after = { ...tag, content: shown, inlineClassName: `query-hint-inline ${id} ${key} ${slot} ${inlineClass(look, px)}${look.style === 'softFill' ? ' query-hint-soft' : ''}` }
        if (separate) separators.set(column, { after, cells: reserved })
        decorations.push({
          range: { startLineNumber: line, endLineNumber: line, startColumn: column, endColumn: column },
          options: {
            showIfCollapsed: true,
            before: gap ? { ...tag, content: '\u00a0', inlineClassName: `query-hint-gap ${key}` } : undefined,
            after
          }
        })
        gap = 0
      }
    }
    // Monaco can split one injection into adjacent spans. Each slot occurs once per line,
    // so only its outside edges get rounded and inset, even beside another hint of the same kind.
    for (const slot of slots) {
      css.push(`.monaco-editor .${slot} + .${slot} { --hint-margin: 0px; --hint-left-inset: 0px; --hint-left-radius: 0px; }`,
        `.monaco-editor .${slot}:has(+ .${slot}) { --hint-right-inset: 0px; --hint-right-radius: 0px; }`)
    }
    const rules = css.join('\n')
    syncSelection(decorations, rules)
    setInlineHints(decorations, rules)
    rendered = decorations.length
    if (resting) return
    // Monaco measures the actual line including its injections. No toolbar, view zone, or editor height change.
    const fragment = page.createDocumentFragment()
    const focused = page.activeElement && focusKeys.get(page.activeElement)
    let restore: HTMLButtonElement | undefined
    for (const { line, actions: labels, overflow } of rows) {
      if (!labels.length && !overflow.length) continue
      const end = editor.getScrolledVisiblePosition({ lineNumber: line, column: model!.getLineMaxColumn(line) })
      const length = editor.getWidthOfLine(line)
      if (!end || length < 0 || end.top < 0 || end.top + end.height > height - horizontalScrollbarHeight) continue
      const offset = length - editor.getScrollLeft() + spaceScale[3]
      const available = width - offset
      if (offset < 0 || available < spaceScale[6]) continue
      const row = page.createElement('div')
      row.className = 'query-hint-row'
      row.style.top = `${end.top}px`
      row.style.left = `${contentLeft + offset}px`
      row.style.height = `${end.height}px`
      row.style.maxWidth = `${available}px`
      row.style.fontSize = `${size}px`
      const add = (items: QueryHintLabel[], label: string, more: boolean) => {
        const button = page.createElement('button')
        button.type = 'button'
        button.className = more ? 'query-hint-overflow' : 'query-hint-action'
        button.textContent = label
        if (!more) {
          const look = styleOf(items[0])
          button.style.fontSize = `${fitSize(look.fontSize)}px`
          button.style.setProperty('--hint-ink', look.color)
          button.style.setProperty('--hint-fill', look.background)
          button.setAttribute('aria-label', items[0].label)
        }
        if (!more && items[0].icon) {
          const icon = page.createElement('span')
          icon.className = codiconClass(items[0].icon)
          icon.dataset.icon = items[0].icon
          icon.setAttribute('aria-hidden', 'true')
          button.prepend(icon)
        }
        const detail = more ? (items.length === 1 ? 'Inspect 1 more hint' : `Inspect ${items.length} more hints`) : describe(items[0])
        if (appearance.hover) button.title = detail
        button.setAttribute(more ? 'aria-label' : 'aria-description', detail)
        const key = more ? line : items[0]
        focusKeys.set(button, key)
        if (key === focused) restore = button
        button.onmousedown = event => { event.preventDefault(); event.stopPropagation() }
        button.onclick = () => {
          if (!button.isConnected) return
          if (!more && items[0].action !== undefined) activate(items[0])
          else inspect(items)
        }
        row.append(button)
        rendered++
      }
      let free = available
      const overflowWidth = (count: number) => Math.ceil(measure('+' + count)) + spaceScale[3]
      const reserve = overflowWidth(overflow.length + labels.length)
      for (const item of labels) {
        const look = styleOf(item), px = fitSize(look.fontSize)
        const label = formatHint(item.label, look.style)
        const needed = Math.ceil(measure(label, px)) + spaceScale[3] + (item.icon ? px + spaceScale[1] : 0)
        if (needed > appearance.maxWidth || free - needed < (overflow.length || item !== labels.at(-1) ? reserve : 0)) overflow.push(item)
        else { free -= needed; add([item], label, false) }
      }
      if (overflow.length && free >= overflowWidth(overflow.length)) add(overflow, `+${overflow.length}`, true)
      fragment.append(row)
    }
    actions.replaceChildren(fragment)
    if (restore) restore.focus({ preventScroll: true })
    else if (focused) editor.focus()
  }

  const view = { dispose, rest, retainSurface, get resting() { return resting }, get rendered() { return rendered }, inspect: () => inspect(hints) }
  queryHintViews.set(editor, view)
  paint()
  return view
}
