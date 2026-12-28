import { Component } from 'react'
import { findInWindows, focusFirst, focusNowhere } from '../../core/focus'

/** The value of a property's row, before its other buttons. */
const rowValue = '.ssis-props-val :is(input, select, textarea, button, [tabindex="0"]):not(:disabled)'

/**
 * Keeps the keyboard in a pane that follows the active package: the control that had it can go as the pane turns to another
 * package, task or Data Flow, or go or be disabled as it is used (Reset, Delete, Save). It moves to the value of its row while
 * that row stays. Draw it first in the pane, in every state, and again in a part that follows a store or a state of its own:
 * it acts only as what draws it does. A class, for only that sees the page before React changes it.
 */
export default class PaneKeyboard extends Component<{ readonly pane: 'variables' | 'columnLineage' | 'properties' }> {
  private host() { return findInWindows(`[data-pane-workspace="ssis"][data-pane="${this.props.pane}"]`) }
  override getSnapshotBeforeUpdate(): { readonly row: Element | null } | null {
    const host = this.host(), active = host?.ownerDocument.activeElement
    return active && host.contains(active) ? { row: active.closest('[data-descriptor-id]') } : null
  }
  override componentDidUpdate(_props: unknown, _state: unknown, had: { readonly row: Element | null } | null): void {
    const host = had ? this.host() : null
    if (!host) return
    // Chromium takes the focus from a disabled control only at the end of the frame.
    const active = host.ownerDocument.activeElement
    if (!focusNowhere(active, host) && !(active && host.contains(active) && active.matches(':disabled'))) return
    const inRow = had?.row?.isConnected ? had.row.querySelector<HTMLElement>(rowValue) : null
    focusFirst([inRow, ...['[data-pane-focus]', 'section[tabindex="-1"]'].map(place => host.querySelector<HTMLElement>(place))])
  }
  override render() { return null }
}
