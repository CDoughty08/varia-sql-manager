import { useEffect, useRef, useState } from 'react'

export interface ChosenSharedScript<T> {
  /** The editor shows a shared script that its task or component does not run yet. */
  readonly pending: boolean
  /** What the user should know about the choice; an error once it kept the editor from applying. */
  readonly hint: string
  readonly refused: boolean
  /** Whether the choice cannot be linked, which keeps the editor from applying its changes. */
  readonly refuse: () => boolean
  /** Links the chosen script. */
  readonly link: () => Promise<void>
  /** The item as the package has it, once the chosen script is linked. Linking writes the package, so changes go on top of this. */
  readonly settle: () => Promise<T>
}

/** The choice of a shared script in the editor of a Script Task or Script Component, which Apply has to carry out. */
export function useChosenSharedScript<T>({ item, chosen, linkedPath, isVisualBasic, onLink, onPendingChange }: {
  readonly item: T
  /** The chosen script, empty when there is none to choose; null when the script is the package's own. */
  readonly chosen: string | null
  readonly linkedPath: string | undefined
  readonly isVisualBasic: boolean
  readonly onLink: ((sharedSourcePath: string) => Promise<T>) | undefined
  readonly onPendingChange: ((pending: boolean) => void) | undefined
}): ChosenSharedScript<T> {
  const linkedRef = useRef<{ readonly from: T; readonly item: T } | null>(null)
  const [refusedChoice, setRefusedChoice] = useState<string | null>(null)
  const pending = chosen !== null && (!chosen || chosen.toLowerCase() !== linkedPath?.toLowerCase())
  const problem = !pending ? null
    : !chosen || !onLink ? 'There is no shared script to link.'
      : isVisualBasic ? 'Only a C# script can be linked, and this one is Visual Basic.' : null
  const canLink = pending && !problem

  useEffect(() => {
    onPendingChange?.(canLink)
    return () => onPendingChange?.(false)
  }, [canLink, onPendingChange])

  const link = async () => {
    if (chosen && onLink) linkedRef.current = { from: item, item: await onLink(chosen) }
  }
  return {
    pending,
    hint: problem ?? (pending ? 'Not linked yet. Apply links it and saves the package.' : ''),
    refused: problem !== null && refusedChoice === chosen,
    refuse: () => {
      if (problem) setRefusedChoice(chosen)
      return problem !== null
    },
    link,
    settle: async () => {
      if (pending) await link()
      return linkedRef.current?.from === item ? linkedRef.current.item : item
    }
  }
}
