// Undo and redo for the whole panel. Typing in one field counts as one change until the field is left.
import { useCallback, useReducer } from 'react'
import type { Values, Written } from '../../description'

interface Change { readonly setting: string; readonly before: Values; readonly typing?: string }
interface State { readonly values: Values; readonly past: readonly Change[]; readonly future: readonly { readonly setting: string; readonly after: Values }[]; readonly last?: { readonly setting: string; readonly did: 'Undone' | 'Redone' }; /** How often a change was undone or redone. */ readonly moves: number }
type Action = { readonly do: 'set'; readonly setting: string; readonly written: Written; readonly typing?: string } | { readonly do: 'undo' | 'redo' }

function next(state: State, action: Action): State {
  const { values, past, future } = state, moves = state.moves + 1
  if (action.do === 'set') {
    const { setting, written, typing } = action, change = past.at(-1)
    const same = typing !== undefined && change?.typing === typing && change.setting === setting
    return { values: { ...values, [setting]: written }, past: same ? past : [...past.slice(-199), { setting, before: values, typing }], future: [], last: undefined, moves: state.moves }
  }
  if (action.do === 'undo') {
    const change = past.at(-1)
    return change ? { values: change.before, past: past.slice(0, -1), future: [...future, { setting: change.setting, after: values }], last: { setting: change.setting, did: 'Undone' }, moves } : state
  }
  const change = future.at(-1)
  return change ? { values: change.after, past: [...past, { setting: change.setting, before: values }], future: future.slice(0, -1), last: { setting: change.setting, did: 'Redone' }, moves } : state
}

export function useHistory(start: Values) {
  const [state, dispatch] = useReducer(next, { values: start, past: [], future: [], moves: 0 })
  return {
    /** The newest change came from typing, so more of it may follow at once. */
    typing: !state.last && state.past.at(-1)?.typing !== undefined,
    values: state.values, last: state.last, moves: state.moves, canUndo: state.past.length > 0, canRedo: state.future.length > 0,
    set: useCallback((setting: string, written: Written, typing?: string) => dispatch({ do: 'set', setting, written, typing }), []),
    undo: useCallback(() => dispatch({ do: 'undo' }), []), redo: useCallback(() => dispatch({ do: 'redo' }), [])
  }
}
