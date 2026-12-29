import { useState } from 'react'

/** What an action of a script editor came to: its changes are applied and it closes, it stays open for more, or it was refused or failed. */
export type ScriptEditorOutcome = 'applied' | 'open' | 'failed'

export interface ScriptEditorRuns {
  readonly busy: () => boolean
  readonly run: (action: () => Promise<ScriptEditorOutcome>) => Promise<ScriptEditorOutcome>
  /** Whether the changes are applied, by the action that runs already or by `apply` after one that leaves the editor open. */
  readonly settle: (apply: () => Promise<boolean>) => Promise<boolean>
}

/**
 * Applying and linking save the package, so a script editor does one at a time. A save or a close that comes meanwhile waits for it and
 * goes on with what it came to. Nothing that such an action waits for may ask the editor to apply, as each would wait for the other.
 */
export function useScriptEditorRuns(): ScriptEditorRuns {
  const [runs] = useState((): ScriptEditorRuns => {
    let running: Promise<ScriptEditorOutcome> | null = null
    return {
      busy: () => running !== null,
      run: action => running = (async () => {
        try { return await action() }
        finally { running = null }
      })(),
      settle: async apply => {
        while (running) {
          const outcome = await running
          if (outcome !== 'open') return outcome === 'applied'
        }
        return apply()
      }
    }
  })
  return runs
}
