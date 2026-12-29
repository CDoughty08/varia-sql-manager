import type { Selection } from 'monaco-editor'

export interface MessagePosition {
  readonly top: number
  readonly selection?: Selection
  readonly following: boolean
  readonly shownError: number
  /** The strip is still positioned at the error or cancellation, before any scroll by the reader. */
  readonly automaticStrip?: boolean
}

export interface JobCardState { expanded?: boolean; childrenOpen?: boolean }

/** One run has separate records for the full log and the Results strip. Keep only coordinates and choices,
 *  never a model, rendered message text, DOM nodes or a live editor. */
export class MessagesViewState {
  filter = 'all'
  position?: MessagePosition
  collapsed?: boolean
  height?: number
  dockTop = 0
  private readonly cards = new Map<string, JobCardState>()

  card(key: string): JobCardState {
    let state = this.cards.get(key)
    if (!state) this.cards.set(key, state = {})
    return state
  }
}
