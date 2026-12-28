import { useEffect, useRef, type ReactNode } from 'react'
import { focusToReturn, isElement } from '../core/focus'

export interface DialogFooterConfirm {
  readonly message: string
  readonly keepLabel?: string
  readonly discardLabel?: string
  readonly alternate?: {
    readonly label: string
    onChoose(): void
  }
  readonly disabled?: boolean
  onKeep(): void
  onDiscard(): void
}

export interface DialogFooterProps {
  /** Secondary actions anchored at the start of the footer row. */
  readonly leading?: ReactNode
  /** Flexible status, staged count, or blocker text rendered between leading and trailing actions. */
  readonly status?: ReactNode
  /** Primary and dismissal actions anchored at the end of the footer row. */
  readonly trailing?: ReactNode
  /** Custom footer groups (for compound layouts such as Connect's two action groups). */
  readonly children?: ReactNode
  /** Wrap buttons onto additional lines cleanly inside narrow dialogs. */
  readonly wrap?: boolean
  /**
   * In-place confirmation state that temporarily replaces the footer actions without changing dialog height. Discard comes
   * first, as a danger button, and Keep last, filled and focused; focus goes back to where it was when the question is dismissed.
   */
  readonly confirm?: DialogFooterConfirm
  readonly className?: string
}

/** Whether the user put the focus on `active`: not the page or the dialog, which take what a removed button leaves, nor a footer button with autofocus. */
const isChosen = (active: Element | null | undefined, footer: HTMLElement): active is HTMLElement =>
  isElement(active) && active !== footer.ownerDocument.body && !active.contains(footer) && !footer.contains(active)

/**
 * Shared dialog action bar with the dialog's own side inset and optional in-place confirmation swap.
 * Direct actions follow the workbench control height. SSIS editors keep their taller form controls.
 * Retains `.connection-footer` alongside `.dialog-footer` so smoke probes and layout styles apply uniformly.
 */
export default function DialogFooter({ leading, status, trailing, children, wrap, confirm, className }: DialogFooterProps) {
  const keepRef = useRef<HTMLButtonElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const beforeRef = useRef<{ readonly focused: HTMLElement | null; readonly button: number; readonly height: number } | null>(null)
  const confirming = !!confirm
  // Read while the footer's own buttons are still there: the question replaces them, the focused one included.
  if (confirming && !beforeRef.current) {
    const focused = focusToReturn(), footer = footerRef.current
    beforeRef.current = {
      focused,
      button: footer && focused ? [...footer.querySelectorAll<HTMLElement>('button')].indexOf(focused) : -1,
      height: footer?.offsetHeight ?? 0
    }
  }
  // Read in the render that dismisses the question, before a returning button's autofocus takes the focus: a control the
  // user went to meanwhile (a check box that made the question moot) keeps it.
  if (!confirming && beforeRef.current) {
    const footer = footerRef.current, active = footer?.ownerDocument.activeElement
    if (footer && isChosen(active, footer)) beforeRef.current = { ...beforeRef.current, focused: active }
  }
  const hasAlternate = !!confirm?.alternate
  useEffect(() => {
    if (!confirming) return
    const footer = footerRef.current
    keepRef.current?.focus()
    return () => {
      const before = beforeRef.current
      beforeRef.current = null
      if (!before || !footer) return
      if (isChosen(footer.ownerDocument.activeElement, footer)) return
      const target = before.focused?.isConnected ? before.focused : footer.isConnected ? footer.querySelectorAll<HTMLElement>('button')[before.button] : undefined
      target?.focus()
    }
  }, [confirming])

  useEffect(() => {
    if (!confirming) return
    const footer = footerRef.current
    if (!footer) return
    const active = footer.ownerDocument.activeElement
    if (!active || active === footer.ownerDocument.body) {
      keepRef.current?.focus()
    }
  }, [confirming, hasAlternate])

  const classes = [
    'connection-footer',
    'dialog-footer',
    wrap && !confirm ? 'is-wrap' : '',
    confirm ? 'is-confirming' : '',
    className ?? ''
  ].filter(Boolean).join(' ')

  if (confirm) {
    // Keyed, so React never turns Keep Editing into one of the footer's own buttons and leaves the focus on it.
    return <div ref={footerRef} className={classes} role="alert" style={beforeRef.current?.height ? { minHeight: beforeRef.current.height } : undefined}>
      <span key="message" className="dialog-footer-message">{confirm.message}</span>
      <button key="discard" type="button" className="ui-button danger" data-control-variant="secondary" disabled={confirm.disabled} onClick={confirm.onDiscard}>
        {confirm.discardLabel ?? 'Discard Changes'}
      </button>
      {confirm.alternate && <button key="alternate" type="button" className="ui-button" data-control-variant="secondary" disabled={confirm.disabled} onClick={confirm.alternate.onChoose}>
        {confirm.alternate.label}
      </button>}
      <button key="keep" ref={keepRef} type="button" className="ui-button primary" disabled={confirm.disabled} onClick={confirm.onKeep}>
        {confirm.keepLabel ?? 'Keep Editing'}
      </button>
    </div>
  }

  if (children !== undefined) return <div ref={footerRef} className={classes}>{children}</div>

  const spacer = status !== undefined ? status : (!wrap || leading ? <span className="dialog-footer-spacer" /> : null)
  return <div ref={footerRef} className={classes}>
    {leading}
    {spacer}
    {trailing}
  </div>
}
