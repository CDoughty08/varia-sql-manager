// Above the editor of a schedule that other jobs use (the Schedules document's detail and a job's Schedules section): which jobs, and once it
// is edited, what saving does to them. It is there before the first edit, and neither that edit, the read that names the jobs nor an Attach
// changes its height, so the field being typed in stays put. The jobs are on one line, cut with a tooltip: the list under the editor has them all.
import type { ReactNode } from 'react'
import Icon from '../Icon'

/** How many jobs the notice names; the rest are counted. */
export const noticeNames = 8

export interface NoticeJob { readonly id: string; readonly name: string; readonly enabled: boolean }
/** The notice's words for a number of jobs: how many, and what a change does to them, each lead ending in the colon their names follow. */
export interface NoticeWords { readonly title: string; readonly quiet: string; readonly runs: string; readonly renamed: string }
interface Props {
  /** What the draft changes: when the schedule runs, or its name alone; nothing yet when undefined. */
  readonly edited?: 'runs' | 'renamed' | undefined
  readonly count: number
  readonly words: (count: number) => NoticeWords
  readonly jobs: readonly NoticeJob[]
  /** The jobs that cannot be named, counted in words. */
  readonly unnamed?: string
  /** Why no job is named, as a sentence. */
  readonly note?: string | undefined
  /** Said instead of the jobs: the draft leaves the schedule to one job or none. */
  readonly over?: string | undefined
  /** Draws a job's name as a link, in the line's own weight; without it the names are bold. */
  readonly job?: (job: NoticeJob) => ReactNode
  /** The way to change the schedule without them. */
  readonly children: ReactNode
}

const bold = (job: NoticeJob) => <strong>{job.name}</strong>
const plain = (lead: string) => lead.replace(/:$/, '.')
/** The number of jobs whose words are at least as long as those for any fewer. */
const roomFor = 10

function Names({ jobs, unnamed = '', draw }: { readonly jobs: readonly NoticeJob[]; readonly unnamed?: string | undefined; readonly draw: (job: NoticeJob) => ReactNode }) {
  const named = jobs.slice(0, noticeNames), rest = jobs.length - named.length
  const words = [...rest ? [`${rest} more`] : [], ...unnamed ? [unnamed] : []]
  const count = named.length + words.length
  return <>{named.map((job, index) => <span key={job.id}>{index ? ', ' : ''}{draw(job)}{job.enabled ? '' : ' (disabled)'}</span>)}
    {words.map((word, index) => <span key={word}>{index === words.length - 1 && count > 1 ? count > 2 ? ', and ' : ' and ' : index || named.length ? ', ' : ''}{word}</span>)}.</>
}

export default function SharedScheduleNotice({ edited, count, words, jobs, unnamed, note, over, job, children }: Props) {
  const said = words(count), lead = said[edited ?? 'quiet'], kept = words(Math.max(count, roomFor))
  const named = !over && (jobs.length > 0 || !!unnamed)
  return <div className="agent-schedule-shared-banner" role="group" aria-label="Shared schedule" data-edited={edited && !over ? true : undefined}>
    <Icon name={edited && !over ? 'warning' : 'info'} />
    {edited && !over && <span className="visually-hidden" role="alert">{`${said.title} ${plain(lead)}`}</span>}
    <div>
      <div className="agent-schedule-shared-lines">
        <p aria-hidden={edited && !over ? true : undefined}>{over ?? <><strong>{said.title}</strong> {named ? lead : plain(lead)}</>}</p>
        {[kept.quiet, kept.runs, kept.renamed].map(text => <p key={text} data-kept aria-hidden="true"><strong>{kept.title}</strong> {text}</p>)}
      </div>
      <p className="agent-schedule-shared-names" title={named ? [...jobs.map(item => `${item.name}${item.enabled ? '' : ' (disabled)'}`), ...unnamed ? [unnamed] : []].join('\n') : undefined}
        // A link past the cut is scrolled to as the keyboard reaches it; the line starts at the first job again after it.
        onBlur={event => { event.currentTarget.scrollLeft = 0 }}>
        {named && <Names jobs={jobs} unnamed={unnamed} draw={job ?? bold} />}{note && !over && `${named ? ' ' : ''}${note}`}
      </p>
      {children}
    </div>
  </div>
}
