import { useEffect, useState } from 'react'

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
    hint: problem ?? (pending ? 'Not linked yet. Apply saves the package and links it.' : ''),
    refused: problem !== null && refusedChoice === chosen,
    refuse: () => {
      if (problem) setRefusedChoice(chosen)
      return problem !== null
    },
    link: async () => { if (chosen && onLink) await onLink(chosen) }
  }
}
