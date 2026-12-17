import type { QueryHintGraph, QueryHintItem } from '../../../shared/query-hints/facts'
import type { HintOverrides } from '../../../shared/settings/query-hints'
import { hintEvidenceLimit } from './query-hint-layout'

type Review = Extract<QueryHintItem, { kind: 'argument' | 'partialKey' | 'relationship' }>

const routineLabels = { builtIn: 'Built-in function', udf: 'User-defined function', procedure: 'Procedure' } as const
const routineControls = { builtIn: 'builtIns', udf: 'udfs', procedure: 'procedures' } as const
const enforcement = { enforced: 'Enforced FK', declared: 'Declared FK', unenforced: 'Unenforced FK' } as const

/** Everything here is inert display text. Never apply a suggested predicate or interpolate raw SQL. */
export function reviewLabel(node: Review, provider: QueryHintGraph['provider'], prefs: HintOverrides) {
  const detailed = prefs[`textEditor.queryHints.${node.kind}.detail`] === 'detailed'
  if (node.kind === 'argument') {
    const { parameter, type, mode, routine, literal, sameName } = node.argument
    if (!prefs[`textEditor.queryHints.argument.${routineControls[routine]}`] ||
      prefs['textEditor.queryHints.argument.literalsOnly'] && !literal ||
      prefs['textEditor.queryHints.argument.skipIdentical'] && sameName) return
    const label = [detailed ? 'Parameter ' + parameter : parameter, prefs['textEditor.queryHints.argument.typeDetail'] && type,
      prefs['textEditor.queryHints.argument.modeDetail'] && mode].filter(Boolean).join(' · ')
    return { label, smart: literal, evidence: routineLabels[routine] + (routine === 'builtIn' ? ' · Known signature' : ' · Indexed signature') }
  }

  const key = node.key
  const status = enforcement[key.enforcement]
  const declared = key.enforcement !== 'enforced'
  const quote = provider === 'sqlserver' ? (part: string) => '[' + part.replaceAll(']', ']]') + ']'
    : (part: string) => '`' + part.replaceAll('\\', '\\\\').replaceAll('`', '\\`') + '`'
  const display = (value: string) => /^[a-z_][a-z0-9_]*$/i.test(value) ? value : quote(value)
  if (node.kind === 'partialKey') {
    if (declared && !prefs['textEditor.queryHints.partialKey.declared']) return
    const missing = key.pairs.filter(pair => !pair.matched)
    const prefix = declared || detailed ? status : 'FK'
    const label = prefs['textEditor.queryHints.partialKey.missing'] === 'count'
      ? `${prefix} · ${key.pairs.length - missing.length} of ${key.pairs.length} matched`
      : `${prefix} also uses ${missing.map(pair => display(pair.child)).join(', ')}`
    let evidence = status + ' · Partial match'
    if (prefs['textEditor.queryHints.partialKey.predicate']) {
      const preview = missing.map(pair =>
        quote(key.child) + '.' + quote(pair.child) + ' = ' + quote(key.parent) + '.' + quote(pair.parent)).join(' AND ')
      // Never show a cut-off predicate as an apparent complete suggestion.
      const detail = evidence + ' · Preview · ' + preview
      if (detail.length <= hintEvidenceLimit) evidence = detail
    }
    return { label, evidence, smart: true }
  }
  if (declared && !prefs['textEditor.queryHints.relationship.unenforced']) return
  const parts: string[] = [status]
  if (prefs['textEditor.queryHints.relationship.keyName'] && key.name) parts.push(display(key.name))
  if (prefs['textEditor.queryHints.relationship.direction']) parts.push(display(key.child) + ' → ' + display(key.parent))
  if (prefs['textEditor.queryHints.relationship.multiplicity'] && key.unique) parts.push('Unique target')
  if (prefs['textEditor.queryHints.relationship.pairs']) parts.push(key.pairs.map(pair =>
    display(pair.child) + ' = ' + display(pair.parent)).join(', '))
  const evidence = status + ' · All declared column pairs matched'
  if (detailed) parts.push(key.pairs.length === 1 ? '1 key pair' : key.pairs.length + ' key pairs')
  return { label: parts.join(' · '), evidence, smart: true }
}
