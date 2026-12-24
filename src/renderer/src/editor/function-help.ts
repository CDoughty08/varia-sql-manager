import type { editor, IPosition } from 'monaco-editor'
import type { Disposable } from '../core/types'

/** Monaco's function help card (ParameterHintsWidget), as a content widget. */
const cardId = 'editor.widget.parameterHintsWidget'
/** `ContentWidgetPositionPreference`, which only the type import has here. */
const above = 1, below = 2
/** What the suggestion list needs under a card that opens below the line: its 12 rows. */
const listRoom = 260

/**
 * Opens function help below the line when the editor has no room for it above: Monaco counts the whole window as room, so
 * near the top the card would cover the query bar while the arguments are typed. The suggestion list, which opens below the
 * line too, moves under the card (`--function-help-room`). Where the window has no room below for both, the card stays above.
 */
export function placeFunctionHelp(instance: editor.IStandaloneCodeEditor, host: HTMLElement): Disposable {
  let card: editor.IContentWidget | undefined, shownAt: IPosition | undefined, isBelow = false
  const roomBelow = (position: IPosition): number => {
    const height = card!.getDomNode().getBoundingClientRect().height, line = instance.getScrolledVisiblePosition(position)
    const box = instance.getDomNode()?.getBoundingClientRect(), view = host.ownerDocument.defaultView
    if (!height || !line || !box || !view || line.top >= height) return 0
    return view.innerHeight - (box.top + line.top + line.height) >= height + listRoom ? height : 0
  }
  // Partial test doubles draw no widgets.
  if (!instance.addContentWidget) return { dispose() {} }
  const add = instance.addContentWidget.bind(instance)
  // Monaco has no option for the card's side. It adds the card here the first time it shows, and asks it for its place.
  instance.addContentWidget = widget => {
    if (widget.getId() === cardId) {
      card = widget
      const own = widget.getPosition.bind(widget)
      widget.getPosition = () => {
        const place = own()
        shownAt = place?.position ?? undefined
        const height = shownAt ? roomBelow(shownAt) : 0
        isBelow = height > 0
        if (isBelow) host.style.setProperty('--function-help-room', `${Math.ceil(height)}px`)
        else host.style.removeProperty('--function-help-room')
        return place && isBelow ? { ...place, preference: [below, above] } : place
      }
    }
    add(widget)
  }
  // Scrolling moves the line without asking the card again.
  const scroll = instance.onDidScrollChange(() => { if (card && shownAt && roomBelow(shownAt) > 0 !== isBelow) instance.layoutContentWidget(card) })
  return { dispose: () => scroll.dispose() }
}
