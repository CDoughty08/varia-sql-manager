import type { ProviderId } from '../providers'
import { hintModeKey, hintPrefix, supportsHint, type HintMode, type HintOverrides } from '../settings/query-hints'
import type { QueryHintId } from './catalog'

export interface HintView {
  readonly provider: ProviderId
  readonly muted?: boolean
  readonly reveal?: boolean
  readonly modes?: Readonly<Partial<Record<QueryHintId, HintMode>>>
}

export interface HintSite {
  readonly smart: boolean
  readonly current: boolean
  readonly selected: boolean
  readonly hasSelection: boolean
}

type Source = 'unsupported' | 'unavailable' | 'master' | 'mute' | 'tab' | 'provider' | 'hint' | 'general'
type Resolution = { readonly mode: Exclude<HintMode, 'inherit'>, readonly source: Source }

/** Supply the validated, default-filled settings for the active release. Missing keys stay dormant. */
export function resolveHintMode(values: HintOverrides, id: QueryHintId, view: HintView): Resolution {
  if (!supportsHint(id, view.provider)) return { mode: 'off', source: 'unsupported' }
  const hint = values[hintModeKey(id)]
  const provider = values[hintModeKey(id, view.provider)]
  if (!hint || !provider || !values['textEditor.queryHints.defaultMode']) return { mode: 'off', source: 'unavailable' }
  if (!values['textEditor.queryHints.enabled']) return { mode: 'off', source: 'master' }
  if (view.muted) return { mode: 'off', source: 'mute' }
  const tab = view.modes?.[id]
  if (tab && tab !== 'inherit') return { mode: tab, source: 'tab' }
  if (provider !== 'inherit') return { mode: provider, source: 'provider' }
  if (hint !== 'inherit') return { mode: hint, source: 'hint' }
  return { mode: values['textEditor.queryHints.defaultMode'], source: 'general' }
}

/** Eligibility for scheduling local work is separate from site filtering and authorization to invoke an action. */
export function requestsHint(mode: HintMode, reveal = false): boolean {
  return mode !== 'off' && mode !== 'inherit' && (mode !== 'onDemand' || reveal)
}

export function showsHint(values: HintOverrides, id: QueryHintId, view: HintView, site: HintSite): boolean {
  const { mode } = resolveHintMode(values, id, view)
  if (!requestsHint(mode, view.reveal) || (id === 'run' && site.hasSelection)) return false
  const scope = values[`${hintPrefix}.${id}.scope`]
  if (scope === 'statement' && !site.current) return false
  if (scope === 'selection' && (!site.hasSelection || !site.selected)) return false
  return !!view.reveal || mode === 'always' || (mode === 'smart' && site.smart) || (mode === 'statement' && site.current)
}
