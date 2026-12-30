import { useEffect, useState } from 'react'
import type { ThemeState } from '../../shared/theme/types'
import { useServiceSnapshot, useWorkbench } from './core/WorkbenchContext'
import Icon from './Icon'
import StateChipPopover from './kit/StateChipPopover'

const shownProblems = 3
function errorText(error: unknown): string { return error instanceof Error ? error.message : 'The operation failed.' }
/** Main numbers each report; the text is part of the key too, because the renderer can add sentences of its own. */
const noticeKey = (state: ThemeState) => `${state.noticeId}\n${state.notice ?? ''}`

/**
 * Theme problems from the main process: renders nothing at rest, and surfaces a status-bar chip + auto-opened pinned
 * floating popover when a theme fell back (alert) or reported warnings (status).
 */
export default function ThemeNotice({ onFocusLost }: { readonly onFocusLost?: () => void }) {
  const { theme, notifications } = useWorkbench()
  const state = useServiceSnapshot(theme)
  const [dismissed, setDismissed] = useState<string>()
  const [busy, setBusy] = useState(false)
  // A button's failure belongs to the notice it was clicked on; a later notice starts without it.
  const [error, setError] = useState<{ notice: string; text: string }>()
  const key = noticeKey(state)
  const active = (!!state.fallback || !!state.notice) && dismissed !== key
  const [open, setOpen] = useState(() => active)

  useEffect(() => {
    setOpen(active)
  }, [active, key])

  if (!active) return null
  const problems = state.problems.slice(0, shownProblems)
  const more = state.problems.length - problems.length + state.problemsOmitted
  async function run(action: () => Promise<void>) {
    setBusy(true); setError(undefined)
    try { await action() } catch (failure) { setError({ notice: key, text: errorText(failure) }) } finally { setBusy(false) }
  }
  const tone = state.fallback ? 'error' : 'warning'
  return <StateChipPopover
    open={open}
    onOpenChange={setOpen}
    tone={tone}
    placement="above"
    align="end"
    dismissOnOutsideClick={false}
    dismissOnModal={false}
    onFocusLost={onFocusLost}
    triggerClassName="theme-notice-chip"
    triggerTitle={state.notice ?? 'Theme notice'}
    triggerContent={<><Icon name={state.fallback ? 'error' : 'warning'} /><span>{state.fallback ? 'Theme fallback' : 'Theme notice'}</span></>}
    popoverClassName={state.fallback ? 'theme-notice' : 'theme-notice warning'}
    popoverRole={state.fallback ? 'alert' : 'status'}
  >
    <div className="theme-notice-text">
      {state.notice && <span>{state.notice}</span>}
      {problems.map((problem, index) => <span key={index}>{`${problem.file}${problem.path ? ' ' + problem.path : ''}: ${problem.message}`}</span>)}
      {more > 0 && <span>+{more} more</span>}
      {error?.notice === key && <span>{error.text}</span>}
    </div>
    <div className="theme-notice-actions">
      <button type="button" disabled={busy} onClick={() => void run(() => theme.openFolder())}>Open Themes Folder</button>
      <button type="button" disabled={busy} onClick={() => void run(async () => {
        const next = await theme.reload() ?? theme.state
        if (!next.fallback && !next.notice) notifications?.notify({ key: 'theme:reloaded', severity: 'info', message: 'Themes reloaded.' })
      })}>Reload</button>
      <button type="button" onClick={() => setDismissed(key)}>Dismiss</button>
    </div>
  </StateChipPopover>
}
