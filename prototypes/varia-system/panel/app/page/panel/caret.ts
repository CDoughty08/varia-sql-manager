/** Where the caret belongs when undo or redo puts another text in place: at the end of the part that changed. What stood
 *  behind the caret is matched first, because in "a))" nothing else says which bracket was typed. */
export function caretAfter(old: string, text: string, caret: number): number {
  const shorter = Math.min(old.length, text.length)
  let end = 0, start = 0
  const matchEnd = (most: number) => { while (end < most && old[old.length - 1 - end] === text[text.length - 1 - end]) end++ }
  matchEnd(Math.min(shorter, old.length - caret))
  while (start < shorter - end && old[start] === text[start]) start++
  matchEnd(shorter - start)
  return text.length - end
}
