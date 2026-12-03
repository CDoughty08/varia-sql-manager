// Pure state for DraftInput: a native date or time input keeps its own typing state per segment (3 then 0 builds 30, then the caret
// moves on), and any value written into the element resets it. So the text shown is the element's own text for as long as it still
// stands for the value the parent holds, and the parent's value is written only when it changed from outside.

/** The element's last text and the value it stood for when typed. */
export interface FieldDraft<T> { readonly text: string; readonly base: T }

/** The text to draw: the draft while the parent still holds what it stood for, otherwise the parent's value formatted. */
export function draftText<T>(draft: FieldDraft<T> | undefined, value: T, format: (value: T) => string): string {
  return draft && Object.is(draft.base, value) ? draft.text : format(value)
}

/** What one input event does: keep its text as the draft and, when it parses to a new value, commit that value. */
export function draftChange<T>(text: string, value: T, parse: (text: string) => T | undefined): { readonly draft: FieldDraft<T>; readonly commit?: T } {
  const parsed = parse(text)
  if (parsed === undefined || Object.is(parsed, value)) return { draft: { text, base: value } }
  return { draft: { text, base: parsed }, commit: parsed }
}
