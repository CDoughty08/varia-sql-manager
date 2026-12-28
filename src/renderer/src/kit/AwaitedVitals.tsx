import Skeleton from './Skeleton'

/** The Vitals of an object not read yet, or not readable: the panel and its switch are there from the start, so the read moves neither. */
export default function AwaitedVitals({ loading }: { readonly loading: boolean }) {
  // The page beside it says what is being read, or why it could not be.
  return loading ? <div aria-hidden="true" className="vitals-block"><Skeleton rows={6} /></div> : <div className="vitals-block"><p className="field-note">Nothing to show.</p></div>
}
