import type { ReactNode } from 'react'
import Icon from './Icon'

/** A note a line has room for; one with a warning icon, or drawn as a pill, is wider than its words. */
export type RoomFor = string | readonly [text: string, drawn: 'icon' | 'pill']
export const withIcon = (notes: Record<string, string>): RoomFor[] => Object.values(notes).map(text => [text, 'icon'])
/** Room for the longest of `notes` at any width, taken before there is one, so a note that comes or goes moves nothing below. */
export function NoteSpace({ notes, children }: { readonly notes: readonly RoomFor[]; readonly children: ReactNode }) {
  return <div className="connect-note-space">{notes.map(note => {
    const [text, drawn] = typeof note === 'string' ? [note] : note
    return <span key={text} aria-hidden="true" data-note={text} data-drawn={drawn} />
  })}{children}</div>
}

/** What loading a list (databases, projects, datasets) says: how it went, or why it failed. `invalid` says instead that what is typed
 *  cannot be used. */
export interface LoadNote { readonly text: string; readonly failed?: boolean; readonly invalid?: boolean }
export const noLoadNote: LoadNote = { text: '' }
/** Always there, empty too, so what it comes to say is read out, except by a `quiet` copy of a line that is read out already.
 *  A failure is a warning: the name can still be typed. */
export function LoadStatus({ note, id, quiet }: { readonly note: LoadNote; readonly id?: string; readonly quiet?: boolean }) {
  const tone = note.invalid ? 'error' : note.failed ? 'warning' : undefined
  return <p className="field-note" id={id} role={quiet ? undefined : 'status'} data-tone={tone}>{tone && <Icon name={tone} />}{note.text}</p>
}
