import { useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { useOptionalWorkbench } from '../core/WorkbenchContext'
import { focusToReturn, focusWindowOf, isElement, returnFocusTo } from '../core/focus'
import { modalOpen } from '../core/modal'
import { SnapshotStore } from '../core/store'
import { windows } from '../core/windows'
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
  readonly tabId?: string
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
  return review ? <Preview key={service.generation} review={review} answer={ok => service.answer(review, ok)} /> : null
}

function Preview({ review, answer }: { review: Review, answer: (ok: boolean) => void }) {
  const workbench = useOptionalWorkbench()
  const title = useId(), description = useId(), cancel = useRef<HTMLButtonElement>(null)
  const highlighted = useRef<HTMLElement>(null)
  const lines = review.line ? review.sql.split(/\r\n?|\n/) : undefined
  const [targetDoc] = useState(() => {
    const tabId = review.tabId ?? workbench?.documents.getSnapshot().activeId
    return (tabId ? workbench?.documents.editorOf(tabId)?.getContainerDomNode?.()?.ownerDocument : undefined)
      ?? windows.activeDocument()
      ?? document
  })
  const [origin] = useState<HTMLElement | null>(() => {
    const active = targetDoc.activeElement
    return isElement(active) && active !== targetDoc.body ? active : focusToReturn()
  })
  const answerRef = useRef(answer)
  answerRef.current = answer
  useEffect(() => {
    const view = targetDoc.defaultView
    if (targetDoc !== document && (!targetDoc.body || !view || view.closed)) { answerRef.current(false); return }
    focusWindowOf(targetDoc)
    cancel.current?.focus()
    highlighted.current?.scrollIntoView({ block: 'center' })
    const dismiss = () => answerRef.current(false)
    if (view && view !== window) view.addEventListener('pagehide', dismiss)
    return () => {
      if (view && view !== window) view.removeEventListener('pagehide', dismiss)
      returnFocusTo(origin)
    }
  }, [origin, targetDoc])
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation()
    trapFocus(event)
    if (event.key === 'Escape') { event.preventDefault(); answer(false) }
  }
  if (targetDoc !== document && (!targetDoc.body || !targetDoc.defaultView || targetDoc.defaultView.closed)) return null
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
        {review.action && <button type="button" className="primary" onClick={() => answer(true)}>{review.action}</button>}
        <button type="button" ref={cancel} onClick={() => answer(false)}>{review.action ? 'Cancel' : 'Close'}</button>
      </>} />
    </div>
  </div>, targetDoc.body)
}
