import type { editor, IPosition } from 'monaco-editor'
import type { Disposable } from '../core/types'

/** Monaco's function help card (ParameterHintsWidget) and suggestion list (SuggestWidget), as content widgets. */
const cardId = 'editor.widget.parameterHintsWidget', listId = 'editor.widget.suggestWidget'
/** `ContentWidgetPositionPreference`, which only the type import has here. */
const above = 1, below = 2

/**
 * Opens function help below the line when the editor has no room for it above: Monaco counts the whole window as room, so
 * near the top the card would cover the query bar while the arguments are typed. A suggestion list that opens below the line
 * too moves under the card (`--function-help-room`). Where the window has no room there for both, the card goes above the
 * line until the list closes.
 */
export function placeFunctionHelp(instance: editor.IStandaloneCodeEditor, host: HTMLElement): Disposable {
  let card: editor.IContentWidget | undefined, list: editor.IContentWidget | undefined
  let shownAt: IPosition | undefined, listSide: number | undefined, isBelow = false, crowded = false
  const roomBelow = (position: IPosition): number => {
    const height = card!.getDomNode().getBoundingClientRect().height, line = instance.getScrolledVisiblePosition(position)
    const box = instance.getDomNode()?.getBoundingClientRect(), view = host.ownerDocument.defaultView
    if (!height || !line || !box || !view || line.top >= height) return 0
    const free = view.innerHeight - (box.top + line.top + line.height)
    // Once the list needs the card's room it keeps it, however short typing makes it: the card changes sides once.
    crowded = listSide === below && (crowded || free < height + list!.getDomNode().getBoundingClientRect().height)
    return !crowded && free >= height ? height : 0
  }
  // Partial test doubles draw no widgets.
  if (!instance.addContentWidget) return { dispose() {} }
  const add = instance.addContentWidget.bind(instance)
  // Monaco has no option for the card's side. It adds each widget here the first time it shows, and asks it for its place.
  instance.addContentWidget = widget => {
    const own = widget.getPosition.bind(widget)
    if (widget.getId() === cardId) {
      card = widget
      widget.getPosition = () => {
        const place = own()
        shownAt = place?.position ?? undefined
        const height = shownAt ? roomBelow(shownAt) : 0
        isBelow = height > 0
        if (!shownAt) crowded = false
        if (isBelow && listSide !== above) host.style.setProperty('--function-help-room', `${Math.ceil(height)}px`)
        else host.style.removeProperty('--function-help-room')
        return place && isBelow ? { ...place, preference: [below, above] } : place
      }
    } else if (widget.getId() === listId) {
      list = widget
      widget.getPosition = () => {
        const place = own()
        listSide = place?.preference[0]
        if (card && shownAt) instance.layoutContentWidget(card)
        return place
      }
    }
    add(widget)
  }
  // Scrolling moves the line without asking the card again.
  const scroll = instance.onDidScrollChange(() => { if (card && shownAt && roomBelow(shownAt) > 0 !== isBelow) instance.layoutContentWidget(card) })
  return { dispose: () => scroll.dispose() }
}
