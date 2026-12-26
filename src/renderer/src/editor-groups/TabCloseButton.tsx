import type { MouseEvent } from 'react'
import { focusNowhere, isElement } from '../core/focus'
import type { GestureService } from '../core/gestures'
import Icon from '../Icon'

interface TabClose {
  readonly disabled?: boolean
  /** Gives the keyboard to the document shown in the tab's own window. */
  focusShown(): void
  close(): void
}

/** Closes a tab the pointer pressed without focusing it: the keyboard stays where it is, unless a tab or nothing has it. */
function closePressed(tab: Element, { focusShown, close }: TabClose): void {
  const page = tab.ownerDocument, active = page.activeElement
  if (focusNowhere(active, tab) || active?.closest('.editor-groups .dv-tab')) {
    focusShown()
    // A document that takes the keyboard a frame later may be closed by then: the tab must not hold it meanwhile.
    if (active && active === page.activeElement) (active as HTMLElement).blur()
  }
  close()
}

/**
 * A document tab's middle-click, which closes it as its X does, wherever on the tab it lands but the rename box. The press
 * never focuses the tab or starts Chromium's autoscroll, also when the gesture has a modifier that is not held.
 */
export function tabMiddleClick(gestures: GestureService, tab: TabClose) {
  const ours = (event: MouseEvent) => event.button === 1 && !(isElement(event.target) && event.target.closest('.tab-rename'))
  return {
    onMouseDown: (event: MouseEvent) => { if (ours(event)) event.preventDefault() },
    onAuxClick: (event: MouseEvent) => {
      if (ours(event) && !tab.disabled && gestures.matches('documentTabs.close', event)) closePressed(event.currentTarget, tab)
    }
  }
}

/**
 * A document tab's X. The press leaves the keyboard where the user is typing (the editor, Object Explorer); the button is
 * disabled while its document closes, so a focus of its own would be lost. From a tab, which takes no text, the keyboard
 * goes to the shown document first, and closing that one passes it on to the next (EditorAreaController).
 */
export default function TabCloseButton({ name, title = `Close ${name}`, ...tab }: TabClose & {
  readonly name: string
  readonly title?: string
}) {
  return <button type="button" className="tab-close" tabIndex={-1} aria-label={`Close ${name}`} title={title} disabled={tab.disabled}
    onMouseDown={event => event.preventDefault()}
    onClick={event => closePressed(event.currentTarget, tab)}><Icon name="close" /></button>
}
