/** A page tab's words. They keep the room their selected weight takes, so choosing a tab never moves the ones after it. */
export default function TabLabel({ text }: { readonly text: string }) {
  return <span className="tab-label" data-label={text}>{text}</span>
}
