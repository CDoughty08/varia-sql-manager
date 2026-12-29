import { useEffect, useState, type HTMLAttributes, type KeyboardEvent, type RefAttributes } from 'react'
import { flushSync } from 'react-dom'

export interface ChosenSharedScript {
  /** The editor shows a shared script that its task or component does not run yet. */
  readonly pending: boolean
  /** What the user should know about the choice; an error once it kept the editor from applying. */
  readonly hint: string
  readonly refused: boolean
  /** Whether the choice cannot be linked, which keeps the editor from applying its changes. */
  readonly refuse: () => boolean
  /** Links the chosen script, which saves the package. The editor's changes are laid over what that made of the item. */
  readonly link: () => Promise<void>
  /** Makes the editor read only while it links, without a change to its looks or to the focus. For the root of the editor. */
  readonly editorProps: HTMLAttributes<HTMLDivElement> & RefAttributes<HTMLDivElement>
}

/** The text is already part of what is being applied. Tabs can still be read, and Cancel and the keys of the window still work. */
const readOnlyProps: ChosenSharedScript['editorProps'] = {
  'aria-busy': true,
  // Text that is refused before it is there leaves the caret alone. React's event of this name does not cover a paste or a deletion.
  ref: editor => {
    const refuse = (event: Event) => { event.preventDefault() }
    editor?.addEventListener('beforeinput', refuse, true)
    return () => editor?.removeEventListener('beforeinput', refuse, true)
  },
  // A list that no change is told of goes back to what it showed.
  onChangeCapture: event => { event.stopPropagation() },
  onInput: event => { event.stopPropagation() },
  onClickCapture: event => {
    if ((event.target as Element).closest('[role="tablist"], [data-while-linking]')) return
    event.preventDefault()
    event.stopPropagation()
  },
  onKeyDownCapture: (event: KeyboardEvent) => {
    if (event.key !== 'Tab' && event.key !== 'Escape' && !event.ctrlKey && !event.metaKey) event.stopPropagation()
  }
}

/** The choice of a shared script in the editor of a Script Task or Script Component, which Apply has to carry out. */
export function useChosenSharedScript({ chosen, linkedPath, isVisualBasic, onLink, onPendingChange }: {
  /** The chosen script, empty when there is none to choose; null when the script is the package's own. */
  readonly chosen: string | null
  readonly linkedPath: string | undefined
  readonly isVisualBasic: boolean
  readonly onLink: ((sharedSourcePath: string) => Promise<unknown>) | undefined
  readonly onPendingChange: ((pending: boolean) => void) | undefined
}): ChosenSharedScript {
  const [linking, setLinking] = useState(false)
  const [refusedChoice, setRefusedChoice] = useState<string | null>(null)
  const pending = chosen !== null && (!chosen || chosen.toLowerCase() !== linkedPath?.toLowerCase())
  const problem = !pending ? null
    : !chosen || !onLink ? 'There is no shared script to link.'
      : isVisualBasic ? 'Only a C# script can be linked, and this one is Visual Basic.' : null
  const canLink = pending && !problem

  // Told again for another choice, which is another change.
  useEffect(() => {
    onPendingChange?.(canLink)
    return () => onPendingChange?.(false)
  }, [canLink, chosen, onPendingChange])

  return {
    pending,
    hint: linking ? 'Linking the script…' : problem ?? (pending ? 'Not linked yet. Apply saves the package and links it.' : ''),
    refused: problem !== null && refusedChoice === chosen,
    refuse: () => {
      if (problem) setRefusedChoice(chosen)
      return problem !== null
    },
    link: async () => {
      if (!chosen || !onLink) return
      // Drawn at once, as a field that is edited after this would not be part of what is applied.
      flushSync(() => setLinking(true))
      try { await onLink(chosen) }
      finally { setLinking(false) }
    },
    editorProps: linking ? readOnlyProps : {}
  }
}
