// Above the editor of a schedule that other jobs use (the Schedules document's detail and a job's Schedules section): which jobs, and once it
// is edited, what saving does to them. It is there before the first edit and as tall then as after it, so the field being typed in stays put.
import type { ReactNode } from 'react'
import Icon from '../Icon'

/** How many jobs the notice names; the rest are counted, and listed under the editor. */
export const noticeNames = 8

export interface NoticeJob { readonly id: string; readonly name: string; readonly enabled: boolean }
interface Props {
  /** What the draft changes: when the schedule runs, or its name alone; nothing yet when undefined. */
  readonly edited?: 'runs' | 'renamed' | undefined
  readonly title: string
  /** What a change does to the jobs, each ending in the colon their names follow. */
  readonly leads: { readonly quiet: string; readonly runs: string; readonly renamed: string }
  readonly jobs: readonly NoticeJob[]
  /** The jobs to keep room for, where the draft takes some of `jobs` away. */
  readonly reserve?: readonly NoticeJob[]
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

function Names({ jobs, unnamed = '', draw }: { readonly jobs: readonly NoticeJob[]; readonly unnamed?: string | undefined; readonly draw: (job: NoticeJob) => ReactNode }) {
  const named = jobs.slice(0, noticeNames), rest = jobs.length - named.length
  const words = [...rest ? [`${rest} more`] : [], ...unnamed ? [unnamed] : []]
  const count = named.length + words.length
  return <>{named.map((job, index) => <span key={job.id}>{index ? ', ' : ''}{draw(job)}{job.enabled ? '' : ' (disabled)'}</span>)}
    {words.map((word, index) => <span key={word}>{index === words.length - 1 && count > 1 ? count > 2 ? ', and ' : ' and ' : index || named.length ? ', ' : ''}{word}</span>)}.</>
}

export default function SharedScheduleNotice({ edited, title, leads, jobs, reserve = jobs, unnamed, note, over, job, children }: Props) {
  const lead = leads[edited ?? 'quiet']
  const line = (words: string, list: readonly NoticeJob[], draw: (item: NoticeJob) => ReactNode, hidden: boolean) => {
    const named = list.length > 0 || !!unnamed
    return <><span aria-hidden={hidden || undefined}><strong>{title}</strong> {named ? words : plain(words)}</span>{named && <> <Names jobs={list} unnamed={unnamed} draw={draw} /></>}{note && ` ${note}`}</>
  }
  return <div className="agent-schedule-shared-banner" role="group" aria-label="Shared schedule" data-edited={edited && !over ? true : undefined}>
    <Icon name={edited && !over ? 'warning' : 'info'} />
    {edited && !over && <span className="visually-hidden" role="alert">{`${title} ${plain(lead)}`}</span>}
    <div>
      <div className="agent-schedule-shared-lines">
        <p>{over ?? line(lead, jobs, job ?? bold, !!edited)}</p>
        {Object.entries(leads).map(([key, words]) => <p key={key} data-kept aria-hidden="true">{line(words, reserve, job ? item => item.name : bold, false)}</p>)}
      </div>
      {children}
    </div>
  </div>
}
