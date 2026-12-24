import Icon from '../Icon'

/**
 * A document tab's X. The press leaves the keyboard where the user is typing (the editor, Object Explorer); the button is
 * disabled while its document closes, so a focus of its own would be lost. From a tab, which takes no text, the keyboard
 * goes to the shown document first, and closing that one passes it on to the next (EditorAreaController).
 */
export default function TabCloseButton({ name, title = `Close ${name}`, disabled, focusShown, close }: {
  readonly name: string
  readonly title?: string
  readonly disabled?: boolean
  focusShown(): void
  close(): void
}) {
  return <button type="button" className="tab-close" tabIndex={-1} aria-label={`Close ${name}`} title={title} disabled={disabled}
    onMouseDown={event => event.preventDefault()}
    onClick={event => {
      const page = event.currentTarget.ownerDocument, active = page.activeElement
      if (!active || active === page.body || active.closest('.editor-groups .dv-tab')) {
        focusShown()
        // A document that takes the keyboard a frame later may be closed by then: the tab must not hold it meanwhile.
        if (active && active === page.activeElement) (active as HTMLElement).blur()
      }
      close()
    }}><Icon name="close" /></button>
}
