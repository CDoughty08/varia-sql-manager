/** Controller registered by a Monaco-backed MessagesView so MenuTargetService and output commands act on its Monaco selection. */
export interface MessagesEditorController {
  selectedText(): string
  hasText(): boolean
  selectAll(): void
  focus(): void
}

const controllers = new WeakMap<Element, MessagesEditorController>()

export function registerMessagesEditor(element: Element, controller: MessagesEditorController): () => void {
  controllers.set(element, controller)
  return () => { if (controllers.get(element) === controller) controllers.delete(element) }
}

export function messagesEditorOf(element: Element | null | undefined): MessagesEditorController | undefined {
  return element ? controllers.get(element) : undefined
}
