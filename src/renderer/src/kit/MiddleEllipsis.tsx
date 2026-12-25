/**
 * Text that gives way in its middle: `start` ends in an ellipsis when there is no room, and `end`, the part that tells it
 * from its neighbours, stays. With `spoken`, screen readers get the text in one piece; leave it out where an accessible name
 * already says it.
 */
export default function MiddleEllipsis({ start, end, spoken = false }: { readonly start: string; readonly end: string; readonly spoken?: boolean }) {
  if (!end) return start
  const cut = <span className="middle-ellipsis" aria-hidden={spoken || undefined}><span>{start}</span><span>{end}</span></span>
  return spoken ? <span className="middle-ellipsis-spoken"><span className="visually-hidden">{start}{end}</span>{cut}</span> : cut
}
