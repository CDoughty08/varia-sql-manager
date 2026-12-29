// The start of some data: the raw text of each line beside the values it gives, or beside what is wrong with it.
// It is read when a value is settled or somebody asks for it, and never because the panel opened.
import { useEffect, useRef, useState } from 'react'
import InlineError from '../../../../../../src/renderer/src/kit/InlineError'
import Icon from '../../../../../../src/renderer/src/Icon'
import type { Answer, DraftOf, Sample, SampleOf } from '../../description'

interface Props {
  readonly sample: SampleOf
  readonly draft: DraftOf
  readonly settles: number
  readonly ask: (method: string, draft: DraftOf, signal: AbortSignal) => Promise<Answer<Sample>>
  readonly missingIs: (setting: string) => string
}
interface Known { readonly of: string; readonly answer: Answer<Sample> }

export default function SampleView({ sample, draft, settles, ask, missingIs }: Props) {
  // Older answers are kept for undo, which starts no code.
  const [known, setKnown] = useState<readonly Known[]>([]), [busy, setBusy] = useState(false), stop = useRef<AbortController>(undefined), box = useRef<HTMLDivElement>(null)
  const now = JSON.stringify(draft), read = async () => {
    stop.current?.abort()
    const mine = stop.current = new AbortController()
    setBusy(true)
    const answer = await ask(sample.method, draft, mine.signal)
    if (mine.signal.aborted) return
    setBusy(false)
    setKnown(all => [{ of: now, answer }, ...all.filter(item => item.of !== now)].slice(0, 20))
  }
  useEffect(() => { if (settles && !known.find(item => item.of === now)?.answer.ok) void read() }, [settles]) // eslint-disable-line
  useEffect(() => () => stop.current?.abort(), [])

  const fresh = known.find(item => item.of === now), { answer } = fresh ?? known.find(item => item.answer.ok && !item.answer.result.missing) ?? {}
  const shown = answer?.ok && !answer.result.missing ? answer.result : undefined, wrong = shown?.lines.filter(line => line.error).length ?? 0
  const nextError = () => {
    const rows = [...box.current?.querySelectorAll<HTMLElement>('tr[data-error]') ?? []], at = rows.indexOf(document.activeElement as HTMLElement)
    rows[(at + 1) % rows.length]?.focus()
  }
  return <section className="sample">
    <h2>{sample.name}</h2>
    <div className="mapper-bar">
      <span role="status">{busy ? 'Reading' : !shown ? 'Not read yet' : `${shown.lines.filter(line => line.values).length} rows, ${wrong} ${wrong === 1 ? 'error' : 'errors'}`}</span>
      <span>
        {wrong > 0 && <button type="button" onClick={nextError} onKeyDown={event => event.stopPropagation()}><Icon name="arrow-down" />Next error</button>}
        <button type="button" aria-label={`Read ${sample.name} again`} title="Read again" aria-disabled={busy || undefined} onClick={() => { if (!busy) void read() }}><Icon name="refresh" spin={busy} />Refresh</button>
      </span>
    </div>
    {sample.help && <p className="mapper-note">{sample.help}</p>}
    {answer && !answer.ok && (answer.why === 'gone' ? <p className="mapper-note" role="status">{answer.message}</p> : <InlineError message={answer.message} copy={false} />)}
    {answer?.ok && answer.result.missing && <p className="mapper-note" role="status">{missingIs(answer.result.missing)}</p>}
    {shown && !fresh && !busy && <p className="mapper-note" role="status">These lines were read with other settings.</p>}
    {shown?.note && <p className="mapper-note">{shown.note}</p>}
    {shown && <div ref={box} className="sample-lines" role="region" aria-label={sample.name} tabIndex={0} data-old={fresh ? undefined : ''}>
      <table>
        <thead><tr><th scope="col">Line</th><th scope="col">As it is</th>{shown.columns.map((name, index) => <th key={index} scope="col">{name}</th>)}</tr></thead>
        <tbody>{shown.lines.map(line => <tr key={line.number} tabIndex={line.error ? -1 : undefined} data-error={line.error ? '' : undefined} data-skipped={line.skipped ? '' : undefined}>
          <th scope="row">{line.number}</th>
          <td className="sample-raw" title={line.raw}>{line.raw}</td>
          {line.error || !line.values ? <td colSpan={Math.max(1, shown.columns.length)}>{line.error ? <span className="mapper-error"><Icon name="error" />{line.error}</span> : line.skipped}</td>
            : line.values.map((value, index) => <td key={index}>{value === null ? <i>null</i> : value === '' ? <i>empty text</i> : value}</td>)}
        </tr>)}</tbody>
      </table>
    </div>}
  </section>
}
