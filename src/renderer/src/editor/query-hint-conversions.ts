import type { QueryHintConversion, QueryHintDataType, QueryHintGraph } from '../../../shared/query-hints/facts'
import type { HintOverrides } from '../../../shared/settings/query-hints'

type Family = 'implicitConversion' | 'narrowing'
type Risk = 'width' | 'precision' | 'scale' | 'encoding'
interface Label { id: Family, label: string, evidence: string }
const sites = { predicate: 'predicates', join: 'joins', expression: 'expressions', write: 'writes', set: 'sets' } as const
const kinds = { predicate: 'predicate', join: 'join', expression: 'expression', write: 'write', set: 'set operation' }
const units = { bytes: 'bytes', utf16: 'UTF-16 units', characters: 'characters' }

// The leading digit of a fixed integer or money type covers only part of the decimal range.
// Compare integer places and fractional places separately. A larger precision can still mean less room.
type Places = readonly [whole: number, fraction: number, partial?: true]
const fixed = new Map<string, Places>([
  ['tinyint', [3, 0, true]], ['smallint', [5, 0, true]], ['int', [10, 0, true]], ['bigint', [19, 0, true]],
  ['smallmoney', [6, 4, true]], ['money', [15, 4, true]], ['INT64', [19, 0, true]],
  ['NUMERIC', [29, 9]], ['BIGNUMERIC', [39, 38, true]]
])
function places(type: QueryHintDataType): Places | undefined {
  const { precision, scale } = type
  if (precision !== undefined && scale !== undefined) return [precision - scale, scale]
  return fixed.get(type.base)
}

function risks({ from, to, literalLength }: QueryHintConversion, google: boolean): Risk[] {
  const reasons: Risk[] = []
  const left = from.capacity, right = to.capacity
  if (google && (to.base === 'STRING' || to.base === 'BYTES') && from.base === to.base) {
    // GoogleSQL drops expression widths. A known destination constraint can reject an unknown
    // input, but only a measured literal can prove it does not fit or rule out the risk.
    if (right && right.size !== 'max' && (literalLength === undefined || literalLength > right.size)) reasons.push('width')
  } else if (left && right) {
    if (left.unit === right.unit && right.size !== 'max' && (left.size === 'max' || left.size > right.size)) reasons.push('width')
    const text = /^(var)?char$/
    // A wider byte string can still lose characters when a different code page
    // is used. Collation names alone do not establish distinct legacy code pages.
    const bothUtf8 = /_UTF8$/i.test(from.collation ?? '') && /_UTF8$/i.test(to.collation ?? '')
    if (left.unit === 'utf16' && text.test(to.base) ||
      text.test(from.base) && text.test(to.base) && from.collation && to.collation &&
      !bothUtf8 && from.collation.toLowerCase() !== to.collation.toLowerCase()) reasons.push('encoding')
  }
  const a = places(from), b = places(to)
  if (a && b) {
    if (a[0] > b[0] || a[0] === b[0] && b[2] || to.base === 'tinyint') reasons.push('precision')
    if (a[1] > b[1]) reasons.push('scale')
  } else if (a && to.base === 'FLOAT64' || b && from.base === 'FLOAT64') reasons.push('precision')
  return reasons
}

function display(type: QueryHintDataType) {
  if (type.capacity) return type.base + '(' + type.capacity.size + ')'
  if (type.precision !== undefined && type.scale !== undefined) return type.base + '(' + type.precision + ',' + type.scale + ')'
  return type.base
}

function suffix({ from, to }: QueryHintConversion) {
  const source = from.capacity?.unit, target = to.capacity?.unit
  if (!target) return ''
  return ' · ' + (source && source !== target ? units[source] + ' to ' : '') + units[target]
}

function implication(reasons: Risk[], certain: boolean, google: boolean) {
  if (certain) return google ? 'The literal exceeds the write limit.' : 'The literal exceeds the cast width.'
  const words: string[] = []
  if (reasons.includes('width')) words.push(google ? 'A longer value can be rejected.' : 'A longer value can be shortened or rejected.')
  if (reasons.includes('encoding')) words.push('Text may change when re-encoded.')
  if (reasons.includes('precision')) words.push('Some values can exceed the range or lose precision.')
  if (reasons.includes('scale')) words.push('Fractional digits can be rounded or discarded.')
  return words.join(' ')
}

/** Keep the two visibility decisions independent, including context, selection and loss filters.
 * At one site the higher-priority label carries the arrow. Both inspector entries retain direction. */
export function conversionLabels(change: QueryHintConversion, provider: QueryHintGraph['provider'], prefs: HintOverrides,
  visible: (id: Family, smart: boolean) => boolean): Label[] {
  if (!prefs['textEditor.queryHints.localInference']) return []
  const { from, to, context, column, explicit, certainLoss, literalLength } = change
  const google = provider === 'bigquery'
  const at = (id: Family) => prefs[`textEditor.queryHints.${id}.${sites[context]}`] &&
    (!prefs[`textEditor.queryHints.${id}.columnOnly`] || column)
  const reasons = risks(change, google)
  const before = display(from), after = display(to)
  if (before === after && !reasons.includes('encoding')) return []
  const arrow = before + ' → ' + after + (before === after ? ' · collation change' : '')
  const cause = explicit ? 'Explicit cast' : 'Implicit ' + kinds[context]
  const labels: Label[] = []

  // Text parsed as a number (or formatted into text) can fail without proving a narrower type.
  // A GoogleSQL assignment to a parameterized type of the same kind checks a constraint only.
  // Both MAX types have a byte ceiling. Even ASCII can need twice the original space as UTF-16.
  const mixedUnits = from.capacity?.unit === 'bytes' && to.capacity?.unit === 'utf16' &&
    (from.capacity.size === 'max' || to.capacity.size !== 'max' && from.capacity.size > to.capacity.size)
  const lossy = !!reasons.length || mixedUnits || !!from.capacity !== !!to.capacity
  const implicit = !explicit && !(google && from.base === to.base) && at('implicitConversion') &&
    prefs[lossy ? 'textEditor.queryHints.implicitConversion.lossy' : 'textEditor.queryHints.implicitConversion.widening'] &&
    visible('implicitConversion', lossy || column && (context === 'join' || context === 'predicate'))
  // A fitting literal does not turn a narrower target type into a widening conversion.
  const selected = change.integerFits ? [] : reasons.filter(key => prefs[`textEditor.queryHints.narrowing.${key}`])
  const narrowing = selected.length > 0 && at('narrowing') && (!explicit || prefs['textEditor.queryHints.narrowing.explicitCasts']) &&
    prefs[certainLoss ? 'textEditor.queryHints.narrowing.certain' : 'textEditor.queryHints.narrowing.potential'] &&
    visible('narrowing', true)
  const riskFirst = (prefs['textEditor.queryHints.narrowing.priority'] ?? 50) >= (prefs['textEditor.queryHints.implicitConversion.priority'] ?? 50)
  if (narrowing) {
    const detail = selected.join(' + ')
    const unitsOn = prefs['textEditor.queryHints.narrowing.units']
    const sizes = unitsOn ? suffix(change) : ''
    const measured = literalLength !== undefined && unitsOn ? ' · Literal length ' + literalLength : ''
    const title = certainLoss ? 'Too long' : prefs['textEditor.queryHints.narrowing.detail'] === 'detailed'
      ? detail[0].toUpperCase() + detail.slice(1) + ' risk' : 'Risk'
    const label = implicit && !riskFirst ? title + sizes : title + ' · ' + arrow + sizes
    const basis = google && from.base === to.base ? 'Write limit' : cause
    labels.push({ id: 'narrowing', label, evidence: basis + ' · ' + arrow + sizes + measured + ' · ' +
      implication(selected, !!certainLoss, google) })
  }
  if (implicit) {
    const label = narrowing && riskFirst ? cause : prefs['textEditor.queryHints.implicitConversion.detail'] === 'detailed'
      ? cause + ' · ' + arrow : arrow
    labels.push({ id: 'implicitConversion', label, evidence: 'Inferred ' + kinds[context] + (column ? ' · Column' : '') + ' · ' + arrow })
  }
  return labels
}
