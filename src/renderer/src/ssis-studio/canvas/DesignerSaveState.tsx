// The save state at the end of a designer's toolbar, one for the package bar and one for the Data Flow bar.
import { useEffect, useState } from 'react'
import ReservedLabel from '../../kit/ReservedLabel'

// Every pan and zoom saves the layout, almost always within a moment: only a save that drags on is worth a word. One that
// fails is reported as a toast by the save itself.
const slowLayoutSaveMs = 1000

export interface DesignerSaveStateProps {
  readonly dirty: boolean
  readonly dirtyTitle: string
  readonly dirtyLabel: string
  readonly cleanTitle: string
  readonly cleanLabel: string
  readonly layoutSaving: boolean
}

export default function DesignerSaveState({ dirty, dirtyTitle, dirtyLabel, cleanTitle, cleanLabel, layoutSaving }: DesignerSaveStateProps) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!layoutSaving) return
    const timer = setTimeout(() => setSlow(true), slowLayoutSaveMs)
    return () => { clearTimeout(timer); setSlow(false) }
  }, [layoutSaving])
  const state = dirty ? { tone: 'warn', text: dirtyLabel, title: dirtyTitle }
    : slow ? { tone: 'neutral', text: 'Saving layout…', title: 'Saving the layout to .varia.json…' }
      : { tone: 'ok', text: cleanLabel, title: cleanTitle }
  return <span className="ssis-clean-git-status" title={state.title}>
    <span className={`ssis-pill ${state.tone}`}>
      <ReservedLabel text={state.text} options={[dirtyLabel, cleanLabel, 'Saving layout…']} />
    </span>
  </span>
}
