// A text that the extension writes, such as the exact request. Asked for when it opens, and again while it stays open. Until
// the new text is here, the old one stays and says that it is old.
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import InlineError from '../../../../../../src/renderer/src/kit/InlineError'
import Icon from '../../../../../../src/renderer/src/Icon'
import type { Answer, DraftOf, Shown, View } from '../../description'
import CodeBox from './CodeBox'

interface Props {
  readonly view: View
  readonly draft: DraftOf
  /** The newest change came from typing, so another one may follow. Anything else is asked at once. */
  readonly typing: boolean
  readonly ask: (method: string, draft: DraftOf, signal: AbortSignal) => Promise<Answer<Shown>>
}
export default function TextView({ view, draft, typing, ask }: Props) {
  const [open, setOpen] = useState(false), [known, setKnown] = useState<{ readonly of: string; readonly answer: Answer<Shown>; readonly again: boolean }>(), [late, setLate] = useState(false)
  const id = useId(), section = useRef<HTMLElement>(null), asked = JSON.stringify(draft), answer = known?.answer, old = known !== undefined && known.of !== asked
  useEffect(() => {
    if (!open || !old && answer?.ok) return
    const stop = new AbortController()
    const timer = setTimeout(() => void ask(view.method, draft, stop.signal).then(result => { if (!stop.signal.aborted) setKnown(before => ({ of: asked, answer: result, again: before !== undefined })) }), known && typing ? 150 : 0)
    return () => { clearTimeout(timer); stop.abort() }
  }, [open, asked]) // eslint-disable-line
  // Only a wait that somebody notices is worth a word to a screen reader. The end of it always is.
  useEffect(() => { setLate(false); if (!old) return; const timer = setTimeout(() => setLate(true), 1000); return () => clearTimeout(timer) }, [old])
  // It is often the last thing in the panel, and would open below the edge. Whoever went on to a field is not pulled back.
  useLayoutEffect(() => { if (open && section.current?.contains(document.activeElement)) section.current.scrollIntoView({ block: 'nearest' }) }, [open, answer === undefined])
  const shown = answer?.ok ? answer.result : undefined
  return <section ref={section} className="text-view">
    <h2><button type="button" aria-expanded={open} aria-controls={open ? id : undefined} title={view.help} onClick={() => { if (open) setKnown(undefined); setOpen(!open) }}><Icon name={open ? 'chevron-down' : 'chevron-right'} />{view.name}</button>
      {open && shown && <span key={known?.of} className="text-view-state" data-state={old ? 'old' : known?.again ? 'new' : undefined} aria-hidden="true">{old ? <><Icon name="refresh" spin />Updating. This is still the old text</> : known?.again ? <><Icon name="check" />Updated</> : ''}</span>}</h2>
    {open && <span className="unseen" role="status">{old ? late ? `${view.name} is being updated` : '' : known?.again && shown ? `${view.name} is updated` : ''}</span>}
    {open && <div id={id} aria-busy={old || undefined}>
      {view.help && <p className="mapper-note">{view.help}</p>}
      {answer && !answer.ok && (answer.why === 'gone' ? <p className="mapper-note" role="status">{answer.message}</p> : <InlineError message={answer.message} copy={false} />)}
      {!answer && <p className="mapper-note" role="status">Loading</p>}
      {shown && <div className="text-view-text" data-old={old ? '' : undefined}><CodeBox value={shown.text} language={view.language} label={old ? `${view.name}, old text` : view.name} lines={Math.min(18, shown.text.split('\n').length + 1)} marks={shown.unknown} /></div>}
      {shown && shown.unknown.length > 0 && <p className="mapper-note" role="note">Known only when it runs: {shown.unknown.join(', ')}</p>}
    </div>}
  </section>
}
