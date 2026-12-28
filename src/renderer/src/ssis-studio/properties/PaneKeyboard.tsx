import { Component } from 'react'
import { findInWindows, focusFirst, focusNowhere } from '../../core/focus'

/**
 * Keeps the keyboard in a pane that follows the active package: the control that had it can go as the pane turns to another
 * package or Data Flow. Draw it first in the pane, in every state. A class, for only that sees the page before React changes it.
 */
export default class PaneKeyboard extends Component<{ readonly pane: 'variables' | 'columnLineage' }> {
  private host() { return findInWindows(`[data-pane-workspace="ssis"][data-pane="${this.props.pane}"]`) }
  override getSnapshotBeforeUpdate(): boolean {
    const host = this.host()
    return !!host?.contains(host.ownerDocument.activeElement)
  }
  override componentDidUpdate(_props: unknown, _state: unknown, had: boolean): void {
    const host = had ? this.host() : null
    if (host && focusNowhere(host.ownerDocument.activeElement, host)) focusFirst(['[data-pane-focus]', 'section[tabindex="-1"]'].map(place => host.querySelector<HTMLElement>(place)))
  }
  override render() { return null }
}
