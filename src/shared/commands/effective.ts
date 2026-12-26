import type { CommandId } from './catalog'
import { validateShortcut, type RefusalReason } from './conflicts'
import { defaultRules, KeySpecError, parseKeySpec, platforms, type Platform, type ResolvedRule } from './keybindings'
import { defaultSchemeId, shortcutScheme, shortcutSchemes, type ShortcutScheme } from './schemes'
import { scopeOfWhen } from './scopes'
import { bindingApplies, emptyShortcutFile, removesRule, type ShortcutBinding, type ShortcutFile } from './shortcut-schema'
import { ruleLock, sameChords } from './shortcut-rules'

/** A binding that is kept in the file but not applied, with fixed wording for the Shortcuts page's banner. */
export interface ShortcutProblem {
  readonly source: 'scheme' | 'user'
  /** The binding's index in its list (the scheme's or the file's `bindings`); −1 for the file's scheme name. */
  readonly index: number
  readonly code: RefusalReason | 'conflict' | 'unmatched' | 'scheme'
  readonly message: string
}
export interface EffectiveShortcuts {
  /** What every consumer uses: the scheme's and the user's additions, narrowest scope first, then the remaining defaults. */
  readonly rules: readonly ResolvedRule[]
  /** The user's applied additions, in `rules` order. */
  readonly userRules: readonly ResolvedRule[]
  /** Catalogue and scheme rules a removal took out. */
  readonly removed: readonly ResolvedRule[]
  readonly scheme: ShortcutScheme
  readonly gestures: Readonly<Record<string, string>>
  readonly problems: readonly ShortcutProblem[]
}

/** Whether some platform's catalogue has the default `binding` removes. */
function matchesElsewhere(binding: ShortcutBinding): boolean {
  return platforms.some(platform => {
    try {
      const chords = parseKeySpec(binding.key, platform)
      return defaultRules(platform).some(rule => removesRule(binding, chords, rule))
    } catch { return false }
  })
}

/**
 * Commands that got a default key after an older command had the same key for the same places. A file from before then freed
 * the key by removing the older command's, and could not name the newer one: its shortcut there keeps working.
 */
export const olderDefaults: Partial<Record<CommandId, CommandId>> = { 'agent.refreshFleetJobs': 'agent.refreshJobs' }

const memo = new WeakMap<ShortcutFile, Map<Platform, EffectiveShortcuts>>()
const byRank = (rules: readonly ResolvedRule[]) => [...rules].sort((a, b) => scopeOfWhen(b.whenSource).rank - scopeOfWhen(a.whenSource).rank)

/**
 * The effective rules on `platform`: catalogue ⊕ scheme ⊕ user. Removals take out the catalogue or scheme rule of their
 * command and key (of one scope when they name it); additions are checked one by one with `validateShortcut` against what is already effective, and one
 * that is refused or conflicts is not applied but reported (a default of `olderDefaults` gives way instead). Entries for another platform are skipped. Pure, memoised
 * per file object, and never throws.
 */
export function effectiveRules(platform: Platform, file: ShortcutFile = emptyShortcutFile): EffectiveShortcuts {
  let perPlatform = memo.get(file)
  const cached = perPlatform?.get(platform)
  if (cached) return cached
  const problems: ShortcutProblem[] = []
  const known = shortcutScheme(file.scheme)
  if (!known) problems.push({ source: 'user', index: -1, code: 'scheme', message: 'This version of Varia does not have the chosen scheme, so it uses the default.' })
  const scheme = known ?? shortcutSchemes.find(entry => entry.id === defaultSchemeId)!

  let base: ResolvedRule[] = [...defaultRules(platform)]
  const removed: ResolvedRule[] = []
  const additions: { rule: ResolvedRule; source: 'scheme' | 'user' }[] = []
  const apply = (bindings: readonly ShortcutBinding[], source: 'scheme' | 'user') => {
    bindings.forEach((binding, index) => {
      if (!binding.remove || !bindingApplies(binding, platform)) return
      let chords: string[]
      try { chords = parseKeySpec(binding.key, platform) } catch (error) {
        if (!(error instanceof KeySpecError)) throw error
        problems.push({ source, index, code: 'parse', message: 'This removal names a key Varia cannot read.' }); return
      }
      const matches = (rule: ResolvedRule) => removesRule(binding, chords, rule)
      const taken = [...base.filter(matches), ...additions.filter(entry => entry.source === 'scheme' && matches(entry.rule)).map(entry => entry.rule)]
      if (!taken.length) {
        // A removal without a platform also travels to platforms where its default does not exist; report only one that
        // matches no default anywhere.
        if (!matchesElsewhere(binding)) problems.push({ source, index, code: 'unmatched', message: 'This removal matches no default shortcut.' })
        return
      }
      const lock = ruleLock(taken[0], platform)
      if (lock) { problems.push({ source, index, code: 'locked', message: lock.reason }); return }
      base = base.filter(rule => !matches(rule))
      for (let at = additions.length - 1; at >= 0; at--) if (additions[at].source === 'scheme' && matches(additions[at].rule)) additions.splice(at, 1)
      removed.push(...taken)
    })
    bindings.forEach((binding, index) => {
      if (binding.remove || !bindingApplies(binding, platform)) return
      const check = () => validateShortcut([...additions.map(entry => entry.rule), ...base], binding, platform, { narrowerScopes: false })
      let verdict = check()
      const { conflicts } = verdict
      const freed = (rule: ResolvedRule) => base.includes(rule) && removed.some(older => older.command === olderDefaults[rule.command] && sameChords(older.chords, rule.chords))
      if (verdict.verdict === 'conflict' && conflicts.every(freed)) {
        base = base.filter(rule => !conflicts.includes(rule))
        verdict = check()
      }
      if (verdict.verdict === 'refused' || verdict.verdict === 'conflict' || !verdict.rule) {
        problems.push({ source, index, code: verdict.reason ?? 'conflict', message: verdict.message }); return
      }
      additions.push({ rule: verdict.rule, source })
    })
  }
  apply(scheme.bindings, 'scheme')
  apply(file.bindings, 'user')

  const added = byRank(additions.map(entry => entry.rule))
  const users = new Set(additions.filter(entry => entry.source === 'user').map(entry => entry.rule))
  const result: EffectiveShortcuts = Object.freeze({
    rules: Object.freeze([...added, ...base]),
    userRules: Object.freeze(added.filter(rule => users.has(rule))),
    removed: Object.freeze(removed),
    scheme,
    gestures: Object.freeze({ ...file.gestures }),
    problems: Object.freeze(problems)
  })
  if (!perPlatform) memo.set(file, perPlatform = new Map())
  perPlatform.set(platform, result)
  return result
}
