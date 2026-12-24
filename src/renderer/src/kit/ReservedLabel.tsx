/**
 * A label that is always as wide as the widest text it can show, so a button or pill changes its words without moving
 * what is beside it. The other texts are drawn invisibly by CSS, so they are neither read out nor found by a search.
 */
export default function ReservedLabel({ text, options }: { readonly text: string; readonly options: readonly string[] }) {
  return <span className="reserved-label">
    <span>{text}</span>
    {options.map(option => option === text ? null : <span key={option} aria-hidden="true" data-reserve={option} />)}
  </span>
}
