const highest = 99
const counted = (count: number, noun: string) => count > 0 ? [`${count.toLocaleString()} ${noun}${count === 1 || noun === 'info' ? '' : 's'}`] : []

interface CornerCountProps {
  readonly errors?: number
  readonly warnings?: number
  readonly info?: number
  readonly spans?: number
  /** A run is still adding to the count. */
  readonly live?: boolean
}

/**
 * How many errors a view has, or else warnings, or else other messages or spans, over the corner of its button's icon. It takes
 * no width, so what is beside the button stays put as a run or a check changes the count. The tooltip has all the counts.
 */
export default function CornerCount({ errors = 0, warnings = 0, info = 0, spans = 0, live = false }: CornerCountProps) {
  const count = errors || warnings || info || spans
  if (count <= 0) return null
  const title = [...counted(errors, 'error'), ...counted(warnings, 'warning'), ...counted(info, 'info'), ...counted(spans, 'span')].join(', ') + (live ? ' so far' : '')
  return <span className="ssis-corner-count">
    <span className={`ssis-sub-tab-count${errors > 0 ? ' is-err' : warnings > 0 ? ' is-warn' : live ? ' is-live' : ''}`} title={title}>{count > highest ? `${highest}+` : count}</span>
  </span>
}
