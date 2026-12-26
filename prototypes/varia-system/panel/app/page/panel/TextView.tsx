// A text that the extension writes, such as the exact request. Asked for when it opens, and again while it stays open.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import InlineError from '../../../../../../src/renderer/src/kit/InlineError'
import Icon from '../../../../../../src/renderer/src/Icon'
import type { Answer, DraftOf, Shown, View } from '../../description'
import CodeBox from './CodeBox'

export default function TextView({ view, draft, ask }: { readonly view: View; readonly draft: DraftOf; readonly ask: (method: string, draft: DraftOf, signal: AbortSignal) => Promise<Answer<Shown>> }) {
  const [open, setOpen] = useState(false), [answer, setAnswer] = useState<Answer<Shown>>(), id = useId(), section = useRef<HTMLElement>(null), asked = JSON.stringify(draft)
  useEffect(() => {
    if (!open) return
    const stop = new AbortController()
    const timer = setTimeout(() => void ask(view.method, draft, stop.signal).then(result => { if (!stop.signal.aborted) setAnswer(result) }), answer ? 300 : 0)
    return () => { clearTimeout(timer); stop.abort() }
  }, [open, asked]) // eslint-disable-line
  // It is often the last thing in the panel, and would open below the edge. Whoever went on to a field is not pulled back.
  useLayoutEffect(() => { if (open && section.current?.contains(document.activeElement)) section.current.scrollIntoView({ block: 'nearest' }) }, [open, answer === undefined])
  const shown = answer?.ok ? answer.result : undefined
  return <section ref={section} className="text-view">
    <h2><button type="button" aria-expanded={open} aria-controls={open ? id : undefined} title={view.help} onClick={() => { if (open) setAnswer(undefined); setOpen(!open) }}><Icon name={open ? 'chevron-down' : 'chevron-right'} />{view.name}</button></h2>
    {open && <div id={id}>
      {view.help && <p className="mapper-note">{view.help}</p>}
      {answer && !answer.ok && (answer.why === 'gone' ? <p className="mapper-note" role="status">{answer.message}</p> : <InlineError message={answer.message} copy={false} />)}
      {!answer && <p className="mapper-note" role="status">Loading</p>}
      {shown && <CodeBox value={shown.text} language={view.language} label={view.name} lines={Math.min(18, shown.text.split('\n').length + 1)} marks={shown.unknown} />}
      {shown && shown.unknown.length > 0 && <p className="mapper-note" role="note">Known only when it runs: {shown.unknown.join(', ')}</p>}
    </div>}
  </section>
}
