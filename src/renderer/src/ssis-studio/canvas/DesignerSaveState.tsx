// The save state at the end of a designer's toolbar, one for the package bar and one for the Data Flow bar.
import { useEffect, useState } from 'react'
import ReservedLabel from '../../kit/ReservedLabel'

// Every pan and zoom saves the layout, almost always within a moment, and most links of a script end as soon: only what drags on
// is worth a word. A save that fails is reported as a toast by the save itself.
const slowMs = 1000

function useSlow(running: boolean): boolean {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!running) return
    const timer = setTimeout(() => setSlow(true), slowMs)
    return () => { clearTimeout(timer); setSlow(false) }
  }, [running])
  return slow
}

export interface DesignerSaveStateProps {
  readonly dirty: boolean
  readonly dirtyTitle: string
  readonly dirtyLabel: string
  readonly cleanTitle: string
  readonly cleanLabel: string
  readonly layoutSaving: boolean
  /** A shared script is being linked, so the package cannot be changed. */
  readonly linking?: boolean
}

export default function DesignerSaveState({ dirty, dirtyTitle, dirtyLabel, cleanTitle, cleanLabel, layoutSaving, linking = false }: DesignerSaveStateProps) {
  const slowSave = useSlow(layoutSaving), slowLink = useSlow(linking)
  const state = slowLink ? { tone: 'neutral', text: 'Linking script…', title: 'A shared script is being linked. The package cannot be changed until that is done.' }
    : dirty ? { tone: 'neutral', text: dirtyLabel, title: dirtyTitle }
      : slowSave ? { tone: 'neutral', text: 'Saving layout…', title: 'Saving the layout to .varia.json…' }
        : { tone: 'ok', text: cleanLabel, title: cleanTitle }
  return <span className="ssis-clean-git-status" title={state.title}>
    <span className={`ssis-pill ${state.tone}`}>
      <ReservedLabel text={state.text} options={[dirtyLabel, cleanLabel, 'Saving layout…', 'Linking script…']} />
    </span>
  </span>
}
