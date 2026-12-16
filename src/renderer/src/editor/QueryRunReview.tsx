import { useEffect, useId, useRef, useSyncExternalStore, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { focusToReturn, returnFocusTo } from '../core/focus'
import { modalOpen } from '../core/modal'
import { SnapshotStore } from '../core/store'
import DialogFooter from '../kit/DialogFooter'
import { trapFocus } from '../trap-focus'

export interface Review {
  readonly title: string
  readonly target: string
  readonly detail: string
  readonly sql: string
  readonly expanded: boolean
  readonly action?: string
  readonly line?: number
}

/** A single transient preview. Never publish its text to the document, recovery or history services. */
export class StatementReview extends SnapshotStore<Review | undefined> {
  private finish?: (ok: boolean) => void
  private sequence = 0
  get generation() { return this.sequence }
  constructor() { super(undefined) }

  ask(request: Review): Promise<boolean> {
    if (this.finish || modalOpen()) return Promise.resolve(false)
    return new Promise(resolve => {
      this.sequence++
      this.finish = resolve
      this.publish(request)
    })
  }

  answer(review: Review, ok: boolean) {
    if (review !== this.getSnapshot()) return
    const finish = this.finish
    this.finish = undefined
    this.publish(undefined)
    finish?.(!!review.action && ok)
  }

  cancel() {
    const review = this.getSnapshot()
    if (review) this.answer(review, false)
  }
}

export function QueryRunReview({ service }: { service: StatementReview }) {
  const review = useSyncExternalStore(service.subscribe, service.getSnapshot, service.getSnapshot)
  return review ? <Preview review={review} answer={ok => service.answer(review, ok)} /> : null
}

function Preview({ review, answer }: { review: Review, answer: (ok: boolean) => void }) {
  const title = useId(), description = useId(), cancel = useRef<HTMLButtonElement>(null)
  const highlighted = useRef<HTMLElement>(null)
  const lines = review.line ? review.sql.split(/\r\n?|\n/) : undefined
  const origin = useRef(focusToReturn())
  useEffect(() => {
    cancel.current?.focus()
    highlighted.current?.scrollIntoView({ block: 'center' })
    return () => returnFocusTo(origin.current)
  }, [])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation()
    trapFocus(event)
    if (event.key === 'Escape') { event.preventDefault(); answer(false) }
  }
  return createPortal(<div className="modal-backdrop">
    <div className="connection-modal query-run-review" role="dialog" aria-modal="true" aria-labelledby={title}
      aria-describedby={description} tabIndex={-1} onKeyDown={keyDown}>
      <div className="connection-heading"><h2 id={title}>{review.title}</h2></div>
      <div className="connection-scroll" id={description}>
        <strong>{review.target}</strong>
        <p>{review.detail}</p>
        <pre className={review.expanded ? 'expanded' : undefined} tabIndex={0} aria-label={review.action ? 'SQL to execute' : 'SQL preview'}>{lines && review.line
          ? <>{lines.slice(0, review.line - 1).join('\n')}{review.line > 1 && '\n'}<mark ref={highlighted}>{lines[review.line - 1]}</mark>{review.line < lines.length && '\n'}{lines.slice(review.line).join('\n')}</>
          : review.sql}</pre>
      </div>
      <DialogFooter wrap trailing={<>
        <button type="button" ref={cancel} onClick={() => answer(false)}>{review.action ? 'Cancel' : 'Close'}</button>
        {review.action && <button type="button" className="primary" onClick={() => answer(true)}>{review.action}</button>}
      </>} />
    </div>
  </div>, document.body)
}
