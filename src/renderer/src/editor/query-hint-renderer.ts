import type * as Monaco from 'monaco-editor/editor/editor.api.js'
import { codiconClass } from '../../../shared/icons'
import { languageLimits } from '../../../shared/language-service'
import { minimumFontSize, spaceScale } from '../../../shared/theme/metrics'
import type { Disposable } from '../core/types'
import { monoFontFamily } from '../fonts'
import type { QuickInputService } from '../quickinput/QuickInputService'
import { hintColumn, hintOpacity, hintRows, inlineLabel, prepareHints, wrappedCells, type QueryHintAppearance, type QueryHintLabel } from './query-hint-layout'
import { queryHintTag, queryHintViews } from './query-hint-target'

export interface QueryHintView extends Disposable {
  readonly rendered: number
  inspect(): boolean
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

/** One immutable presentation for this editor, model and revision. Retirement is final, even on undo or URI reuse. */
export function renderQueryHints(
  monaco: typeof Monaco, editor: Monaco.editor.ICodeEditor, quickInput: QuickInputService, owner: QueryHintOwner,
  items: readonly QueryHintLabel[], appearance: QueryHintAppearance
): QueryHintView | undefined {
  queryHintViews.get(editor)?.dispose()
  const model = editor.getModel(), container = editor.getContainerDomNode()
  const page = container.ownerDocument, win = page.defaultView
  if (!win || !model || model.isDisposed() || model.getValueLength() > languageLimits.documentCharacters || editor.inComposition) return
  const version = model.getVersionId()
  const hints = prepareHints(model, items)
  if (!hints.length || !owner.current() || !container.isConnected || page.hidden) return

  const collection = editor.createDecorationsCollection()
  const actions = page.createElement('div')
  actions.className = 'query-hint-actions'
  const widget = { getId: () => 'varia.queryHints', getDomNode: () => actions, getPosition: () => null }
  editor.addOverlayWidget(widget)
  const id = `query-hint-${++nextView}`
  // Monaco supplies a class, not a DOM element, per injection. Only numeric layout values enter these scoped rules.
  const style = page.createElement('style')
  container.append(style)
  const context = page.createElement('canvas').getContext('2d')
  let disposed = false, rendered = 0
  let frame: number | undefined
  let picker: number | undefined
  let hover = new Map<string, string>()
  const focusKeys = new WeakMap<Element, QueryHintLabel | number>()
  const current = () => !disposed && !model.isDisposed() && editor.getModel() === model && model.getVersionId() === version
    && !page.hidden && container.isConnected && container.ownerDocument === page && owner.current()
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
    const node = (event.target as Element | null)?.closest?.<HTMLElement>('.query-hint-inline, .query-hint-gap, .query-hint-row')
    if (!node) return
    owner.cancelHover()
    // Capturing the pointer here means the pinned Monaco controller cannot see the pointer leave
    // the preceding token. Cancel both its sticky-hover scheduler and its pending provider request.
    const controller = editor.getContribution<Disposable & { _cancelScheduler?(): void, hideContentHover?(): void }>('editor.contrib.contentHover')
    controller?._cancelScheduler?.()
    controller?.hideContentHover?.()
    if (actions.contains(node)) return
    if (event.type === 'mousedown') event.preventDefault()
    event.stopPropagation()
    if (appearance.hover) {
      const key = Array.from(node.classList).find(name => hover.has(name))
      if (key) node.title = hover.get(key)!
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (frame !== undefined) win!.cancelAnimationFrame(frame)
    if (picker !== undefined && quickInput.getSnapshot().session === picker) quickInput.hide('blur')
    queryHintViews.delete(editor)
    stop()
    for (const sub of listeners) sub.dispose()
    page.removeEventListener('visibilitychange', check)
    container.removeEventListener('mousemove', guard, true)
    container.removeEventListener('mousedown', guard, true)
    collection.clear()
    editor.removeOverlayWidget(widget)
    style.remove()
    rendered = 0
  }
  const check = () => { if (!current()) dispose() }
  const queue = () => {
    if (disposed || frame !== undefined) return
    frame = win.requestAnimationFrame(() => { frame = undefined; paint() })
  }
  const listeners = [
    editor.onWillChangeModel(dispose), editor.onDidChangeModelContent(dispose), editor.onDidChangeModelLanguage(dispose),
    editor.onDidDispose(dispose), model.onWillDispose(dispose), editor.onDidCompositionStart(dispose),
    editor.onDidChangeHiddenAreas(queue), editor.onDidLayoutChange(queue), editor.onDidChangeConfiguration(queue),
    editor.onDidChangeModelOptions(queue),
    editor.onDidScrollChange(e => { if (e.scrollTopChanged || e.scrollLeftChanged) queue() })
  ]
  if (appearance.hideCaret) listeners.push(editor.onDidChangeCursorPosition(queue))
  page.addEventListener('visibilitychange', check)
  container.addEventListener('mousemove', guard, true)
  container.addEventListener('mousedown', guard, true)
  const stop = owner.subscribe(check)

  function paint() {
    if (!current()) { dispose(); return }
    const { contentLeft, contentWidth, verticalScrollbarWidth, height, horizontalScrollbarHeight } = editor.getLayoutInfo()
    const width = contentWidth - verticalScrollbarWidth
    const { spaceWidth, lineHeight, typicalFullwidthCharacterWidth, typicalHalfwidthCharacterWidth } = editor.getOption(monaco.editor.EditorOption.fontInfo)
    const wide = Math.max(2, Math.ceil(typicalFullwidthCharacterWidth / typicalHalfwidthCharacterWidth))
    const tabSize = model!.getOptions().tabSize
    const size = Math.max(minimumFontSize, Math.min(appearance.fontSize, lineHeight))
    const wrappingColumn = editor.getOption(monaco.editor.EditorOption.wrappingInfo).wrappingColumn
    const rows = hintRows(hints, appearance, {
      ranges: editor.getVisibleRanges(), width, spaceWidth, wrappingColumn, hiddenLine: hidden(),
      text: line => model!.getLineContent(line), offset: (line, column) => editor.getOffsetForColumn(line, column)
    })
    if (context) context.font = `${size}px ${monoFontFamily}`
    const measure = (value: string) => context?.measureText(value).width ?? value.length * spaceWidth
    const decorations: Monaco.editor.IModelDeltaDecoration[] = []
    const css = [`.monaco-editor .${id}.query-hint-inline { display: inline; font-size: ${size}px; opacity: ${hintOpacity(appearance.opacity) / 100}; }`]
    hover = new Map()
    for (const row of rows) {
      const line = row.line, text = model!.getLineContent(line)
      // A projection on a wrapping line may only spend the remaining cells. Avoid creating new visual lines.
      let cells = wrappingColumn < 0 ? Infinity : wrappingColumn - wrappedCells(text, tabSize, wide)
      const lastTab = wrappingColumn < 0 ? -1 : text.lastIndexOf('\t')
      for (const item of row.labels) {
        const column = hintColumn(text, item)
        const clipped = inlineLabel(item.label, appearance, measure)
        if (!clipped) { row.overflow.push(item); continue }
        const content = '\u00a0' + clipped.replaceAll(' ', '\u00a0')
        if (wrappingColumn >= 0) {
          // Monaco wraps injected text at the editor font's cell widths. A later tab can advance to the next stop.
          const columns = wrappedCells(content, tabSize, wide)
          const tab = lastTab >= column - 1 ? tabSize - 1 : 0
          const cost = Math.max(columns, Math.ceil(measure(content) / spaceWidth)) + tab
          if (cost > cells) { row.overflow.push(item); continue }
          cells -= cost
        }
        const key = `${id}-${decorations.length}`
        // An independent spacer leaves the original caret at the left edge, even when remeasuring after scroll.
        const tag = { cursorStops: monaco.editor.InjectedTextCursorStops.None, attachedData: queryHintTag, inlineClassNameAffectsLetterSpacing: true }
        if (row.gap) css.push(`.monaco-editor .${key}.query-hint-gap { display: inline-block; width: ${row.gap}px; }`)
        hover.set(key, `${item.label} · ${describe(item)}`)
        decorations.push({
          range: { startLineNumber: line, endLineNumber: line, startColumn: column, endColumn: column },
          options: {
            showIfCollapsed: true,
            before: row.gap ? { ...tag, content: '\u00a0', inlineClassName: `query-hint-gap ${key}` } : undefined,
            after: { ...tag, content, inlineClassName: `query-hint-inline ${id} ${key}` }
          }
        })
      }
    }
    const rules = css.join('\n')
    if (style.textContent !== rules) style.textContent = rules
    collection.set(decorations)
    rendered = decorations.length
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
        const needed = Math.ceil(measure(item.label)) + spaceScale[3] + (item.icon ? size + spaceScale[1] : 0)
        if (needed > appearance.maxWidth || free - needed < (overflow.length || item !== labels.at(-1) ? reserve : 0)) overflow.push(item)
        else { free -= needed; add([item], item.label, false) }
      }
      if (overflow.length && free >= overflowWidth(overflow.length)) add(overflow, `+${overflow.length}`, true)
      fragment.append(row)
    }
    actions.replaceChildren(fragment)
    if (restore) restore.focus({ preventScroll: true })
    else if (focused) editor.focus()
  }

  const view = { dispose, get rendered() { return rendered }, inspect: () => inspect(hints) }
  queryHintViews.set(editor, view)
  paint()
  return view
}
