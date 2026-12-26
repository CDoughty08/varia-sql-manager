/**
 * Shortcut scopes: the presets a user shortcut can apply in (Tools › Options › Environment › Shortcuts, "Use new
 * shortcut in"). There is no free `when` text: each preset is a fixed clause. A catalogue keybinding whose `when` is no
 * preset's shows as Custom, which can only be kept or reset.
 */
export const scopeIds = ['global', 'queryEditor', 'resultsGrid', 'messages', 'objectExplorer', 'tableDesigner', 'activityMonitor', 'documentTabs', 'ssisCanvas'] as const
export type ScopeId = typeof scopeIds[number]
/** A preset, a query's output (only the catalogue's own shortcuts work in it), or Custom for a catalogue `when` that matches none. */
export const scopeKinds = [...scopeIds, 'queryOutput', 'custom'] as const
export type ScopeKind = typeof scopeKinds[number]

export interface ShortcutScope {
  readonly id: ScopeKind
  readonly title: string
  /** The clause a user shortcut in this scope gets; Global has none. */
  readonly when?: string
  /**
   * Of two scopes the higher rank wins where both apply, and effective rules list it first: a narrower scope may shadow a
   * Global shortcut, and either of them the output's own key.
   */
  readonly rank: number
  /**
   * What an unmodified typing key (a letter, Space, Enter, an arrow…) does here: `guard` appends `!textInputFocus`, so
   * the key still types in text boxes; `refuse` refuses it, because text has focus wherever the scope applies.
   */
  readonly typing: 'guard' | 'refuse'
}

export type PresetScope = ShortcutScope & { readonly id: ScopeId }
export const shortcutScopes: readonly PresetScope[] = [
  { id: 'global', title: 'Global', rank: 0, typing: 'guard' },
  { id: 'queryEditor', title: 'SQL Query Editor', when: 'editorFocus || queryBarFocus', rank: 1, typing: 'refuse' },
  { id: 'resultsGrid', title: 'Results Grid', when: 'outputGridFocus', rank: 1, typing: 'guard' },
  { id: 'messages', title: 'Messages', when: 'messagesFocus', rank: 1, typing: 'guard' },
  { id: 'objectExplorer', title: 'Object Explorer', when: "activePanel == 'explorer' && !inputFocus", rank: 1, typing: 'guard' },
  { id: 'tableDesigner', title: 'Table Designer', when: 'designerFocus', rank: 1, typing: 'guard' },
  { id: 'activityMonitor', title: 'Activity Monitor', when: 'activityMonitorFocus', rank: 1, typing: 'guard' },
  { id: 'documentTabs', title: 'Document Tabs', when: 'documentTabFocus && !inputFocus', rank: 1, typing: 'guard' },
  { id: 'ssisCanvas', title: 'SSIS Canvas', when: 'ssisCanvasFocus', rank: 1, typing: 'guard' }
]
/** Where a query's output has the focus. The documents left out refresh on F5 and have no output. */
export const queryOutputWhen = "activePanel == 'output' && !activeDocumentIsSsis && !activeDocumentIsSsisOperations && !activeDocumentIsJobActivity && !activeDocumentIsFleetJobActivity && !activeDocumentIsJobHistory"
/** Ranked below Global, so any shortcut the user assigns to the key works in the output, whatever its scope. */
export const queryOutputScope: ShortcutScope = { id: 'queryOutput', title: 'Query Output', when: queryOutputWhen, rank: -1, typing: 'refuse' }
export const customScope: ShortcutScope = { id: 'custom', title: 'Custom', rank: 1, typing: 'refuse' }

const byId = new Map<string, PresetScope>(shortcutScopes.map(scope => [scope.id, scope]))
export const isScopeId = (value: unknown): value is ScopeId => typeof value === 'string' && (scopeIds as readonly string[]).includes(value)
export const shortcutScope = (id: ScopeId): PresetScope => byId.get(id)!

/** The guard `typing: 'guard'` adds to an unmodified typing key's clause. */
export const typingGuard = '!textInputFocus'
/** The clause a user shortcut in `scope` gets: the preset's, with the typing guard when `guarded`. */
export function scopeWhen(scope: ScopeId, guarded: boolean): string | undefined {
  const { when } = shortcutScope(scope)
  if (!guarded) return when
  return when === undefined ? typingGuard : `(${when}) && ${typingGuard}`
}

const byWhen = new Map<string, ShortcutScope>([[queryOutputWhen, queryOutputScope], ...shortcutScopes.flatMap(scope => {
  const entries: (readonly [string, ShortcutScope])[] = [
    [scopeWhen(scope.id, false) ?? '', scope],
    [scopeWhen(scope.id, true)!, scope]
  ]
  if (scope.when && !scope.when.includes(' ')) {
    entries.push([`${scope.when} && ${typingGuard}`, scope])
  }
  return entries
})])
/** The scope a rule's `when` source belongs to: Global without one, the preset or Query Output when it is that clause, else Custom. */
export const scopeOfWhen = (whenSource: string | undefined): ShortcutScope => byWhen.get(whenSource ?? '') ?? customScope
