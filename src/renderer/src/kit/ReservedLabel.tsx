/**
 * A label that is always as wide as the widest text it can show, so a button or pill changes its words without moving
 * what is beside it. The texts that hold the width are drawn invisibly by CSS, so they are neither read out nor found by
 * a search. In a button they have the primary button's weight, so becoming the primary button does not widen it either.
 */
export default function ReservedLabel({ text, options }: { readonly text: string; readonly options: readonly string[] }) {
  return <span className="reserved-label">
    <span>{text}</span>
    {options.map(option => <span key={option} aria-hidden="true" data-reserve={option} />)}
  </span>
}
