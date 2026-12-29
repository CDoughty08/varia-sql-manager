// What the panel works out from a description and the values, without drawing anything.
import type { Context, Described, DraftOf, Field, Fixed, Incoming, Mapping, Saved, Setting, Step, TargetColumn, Values, Written } from '../../description'
import reservedWords from '../../csharp-words.json'

const emptyOf = (setting: Setting): Fixed => {
  if (setting.default !== undefined) return typeof setting.default === 'boolean' ? setting.default : String(setting.default)
  switch (setting.control) {
    case 'switch': return false
    case 'columns': case 'fields': return []
    case 'mapper': return {}
    default: return ''
  }
}
export const valueOf = (setting: Setting, values: Values): Written => values[setting.id] ?? (setting.modes ? { mode: setting.modes[0], text: String(setting.default ?? '') } : { mode: 'fixed', value: emptyOf(setting) })

/** Hidden settings keep their values, so a look at another choice loses nothing. */
export function isShown(setting: Setting, step: Step, values: Values): boolean {
  const { showIf } = setting
  if (!showIf) return true
  const other = step.settings.find(item => item.id === showIf.setting)
  if (!other) return true
  const now = valueOf(other, values)
  // Nobody knows yet which it will be, so nothing is held back.
  return now.mode !== 'fixed' || showIf.values.some(value => String(value) === String(now.value))
}

const units: Readonly<Record<string, number>> = { ms: 0.001, s: 1, min: 60, h: 3600, d: 86400 }
/** "90 s", "5 min" or "1 h 30 min" in seconds. */
export function secondsOf(text: string): number | undefined {
  const parts = [...text.trim().matchAll(/(\d+(?:\.\d+)?)\s*(ms|s|min|h|d)(?![a-z])\s*/gy)]
  return parts.length && parts.map(part => part[0]).join('') === text.trim() ? parts.reduce((sum, part) => sum + Number(part[1]) * units[part[2]], 0) : undefined
}

// --- The column mapper ---

/** The name as the extension spells it. Another letter case is the same column, unless there are both. */
export const spelled = (name: string, names: readonly string[]) => names.includes(name) ? name : names.find(item => item.toLowerCase() === name.toLowerCase())

export interface MappedColumn {
  readonly name: string
  /** Its name in the mapping, as it was typed. */
  readonly key: string
  readonly column?: TargetColumn
  readonly from: string
  readonly byHand: boolean
  /** Why it takes no value, now or ever. */
  readonly closed?: string
  readonly error?: string
}
export function mapColumns(mapping: Mapping, columns: readonly TargetColumn[] | undefined, incoming: readonly Incoming[], step: Step, values: Values): MappedColumn[] {
  const match = (name: string) => (incoming.find(item => item.name === name) ?? incoming.find(item => item.name.toLowerCase() === name.toLowerCase()))?.name ?? ''
  const names = (columns ?? []).map(column => column.name), keys = new Map(Object.keys(mapping).map(key => [spelled(key, names), key]).filter(([name]) => name !== undefined).reverse() as [string, string][])
  for (const name of names) if (Object.hasOwn(mapping, name)) keys.set(name, name)
  const known = (columns ?? []).map((column): MappedColumn => {
    const { name, openIf } = column
    const other = openIf && step.settings.find(item => item.id === openIf.setting), now = other && valueOf(other, values)
    const closed = column.closed ?? (openIf && now?.mode === 'fixed' && String(now.value) !== openIf.value ? `${openIf.otherwise}. ${other!.label} decides this` : undefined)
    const key = keys.get(name) ?? name, byHand = Object.hasOwn(mapping, key)
    if (closed) return { name, key, column, from: '', byHand: false, closed }
    const from = byHand ? mapping[key] : match(name)
    const error = from && !incoming.some(item => item.name === from) ? `No incoming column is called ${from}.`
      // Whether it is open depends on a value that is not known yet.
      : !from && !column.whenEmpty && !(openIf && now?.mode !== 'fixed') ? 'It must get a value.' : undefined
    return { name, key, column, from, byHand, error }
  })
  const used = new Set(known.map(row => row.key))
  const extra = Object.keys(mapping).filter(name => !used.has(name)).map((name): MappedColumn => ({
    name, key: name, from: mapping[name], byHand: true,
    error: columns ? `${name} is not a column there.` : mapping[name] && !incoming.some(item => item.name === mapping[name]) ? `No incoming column is called ${mapping[name]}.` : mapping[name] ? undefined : 'Pick the column that fills it.'
  }))
  return [...known, ...extra]
}

/** The incoming columns that fill nothing. */
export const unusedOf = (rows: readonly MappedColumn[], incoming: readonly Incoming[]) => incoming.filter(item => !rows.some(row => row.from === item.name))

/** The values of the settings that an answer depends on, or undefined if one of them is not fixed or empty. */
export function describedFor(setting: Setting, step: Step, values: Values): string | undefined {
  const read = (setting.describe?.reads ?? []).map(id => {
    const other = step.settings.find(item => item.id === id), now = other && valueOf(other, values)
    return now?.mode === 'fixed' && now.value !== '' ? now.value : undefined
  })
  return read.includes(undefined) ? undefined : JSON.stringify(read)
}
export type DescribedBy = Readonly<Record<string, Described>>
/** Answers are kept by what was asked, so undoing a change also brings back the columns that belong to it. */
export const answerKey = (setting: Setting, asked: string) => `${setting.id} ${asked}`

export interface Facts { readonly step: Step; readonly values: Values; readonly context: Context; readonly answers: DescribedBy }
export function columnsOf(setting: Setting, { step, values, answers }: Facts): readonly TargetColumn[] | undefined {
  const asked = describedFor(setting, step, values)
  return asked === undefined ? undefined : answers[answerKey(setting, asked)]?.items
}
export function mappedBy(setting: Setting, facts: Facts): MappedColumn[] {
  const now = valueOf(setting, facts.values)
  return now.mode === 'fixed' ? mapColumns(now.value as Mapping, columnsOf(setting, facts), facts.context.incoming, facts.step, facts.values) : []
}

/** The chosen columns, as the extension spells them where that is known. */
function chosenOf(setting: Setting, chosen: readonly string[], facts: Facts): readonly string[] {
  const map = facts.step.settings.find(item => item.id === setting.columnsOf?.map), names = (map && columnsOf(map, facts) || []).map(column => column.name)
  return [...new Set(chosen.map(name => spelled(name, names) ?? name))]
}

// --- A list of columns ---

const typeLike = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\d+/g, '\\d+')}$`)
/** The type that is offered and that this one is an example of: decimal(9,2) is one of decimal(18,2). */
export const typeOf = (setting: Setting, type: string) => setting.types?.find(item => typeLike(item.name).test(type))
/** What is wrong with each column, in their order. */
export function fieldErrors(setting: Setting, fields: readonly Field[]): (string | undefined)[] {
  return fields.map(field => {
    if (!field.name.trim()) return 'Give it a name.'
    if (fields.filter(other => other.name.toLowerCase() === field.name.toLowerCase()).length > 1) return 'There are two columns with this name.'
    const type = typeOf(setting, field.type)
    if (!type) return `${field.type || 'Nothing'} is not one of the types.`
    return type.format && !field.format ? `Write how it looks, such as ${type.format}.` : undefined
  })
}

// --- Errors and values ---

/** Not the ones that mean something only here and there, such as var and record. Those can be names. */
const reserved: ReadonlySet<string> = new Set(reservedWords)

export function errorOf(setting: Setting, facts: Facts): string | undefined {
  const now = valueOf(setting, facts.values)
  if (now.mode === 'variable') {
    if (!now.text.trim()) return mayBeEmpty(setting) ? undefined : 'Pick a variable.'
    const variable = facts.context.variables.find(item => item.name === now.text.trim())
    if (!variable) return `There is no variable called ${now.text.trim()}.`
    return fits(variable.type, setting.type) ? undefined : `${variable.name} is of type ${variable.type}. ${setting.type} is needed here.`
  }
  if (now.mode === 'code') return now.text.trim() || mayBeEmpty(setting) ? undefined : 'Write an expression.'
  const { value } = now
  if (setting.control === 'mapper') {
    const wrong = mappedBy(setting, facts).filter(row => row.error).length
    return wrong ? `${wrong} ${wrong === 1 ? 'column needs' : 'columns need'} a look.` : undefined
  }
  if (setting.control === 'columns') {
    const map = facts.step.settings.find(item => item.id === setting.columnsOf?.map)
    if (setting.needed && !(value as readonly string[]).length) return 'Pick at least one column.'
    if (!map || valueOf(map, facts.values).mode !== 'fixed' || !columnsOf(map, facts)) return undefined
    const rows = mappedBy(map, facts), chosen = chosenOf(setting, value as readonly string[], facts), lost = chosen.find(name => !rows.some(row => row.name === name))
    if (lost !== undefined) return `There is no column called ${lost}.`
    const bare = setting.columnsOf?.onlyFilled ? chosen.find(name => !rows.find(row => row.name === name)?.from) : undefined
    return bare === undefined ? undefined : `${bare} gets no value in ${map.label}.`
  }
  if (setting.control === 'fields') {
    const fields = value as readonly Field[], wrong = fieldErrors(setting, fields).filter(Boolean).length
    if (setting.needed && !fields.length) return 'Add at least one column.'
    return wrong ? `${wrong} ${wrong === 1 ? 'column needs' : 'columns need'} a look.` : undefined
  }
  if (typeof value !== 'string') return undefined
  if (!value.trim()) return setting.needed || setting.whenEmpty === undefined && (setting.control === 'number' || setting.control === 'duration') ? `${setting.label} is needed.` : undefined
  if (setting.control === 'connection' && !facts.context.connections.some(item => item.name === value && item.kind === setting.kind)) return `The project has no connection called ${value} that fits here.`
  if (setting.variableName) {
    if (!/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(value)) return 'Write a name with letters, digits and _ that does not start with a digit.'
    if (reserved.has(value)) return `${value} is a word of C# itself. Write another name.`
    if (facts.context.variables.some(item => item.name === value)) return `There is already a variable called ${value}.`
  }
  if (setting.control === 'choice' && !setting.choices?.some(item => item.value === value)) return `${value} is not one of the choices.`
  if (setting.control === 'duration' && secondsOf(value) === undefined) return 'Write a time such as 90 s, 5 min or 1 h 30 min.'
  if (setting.control === 'number') {
    if (!/^-?\d+$/.test(value.trim())) return 'Write a whole number.'
    const [from, to] = setting.range ?? [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]
    if (Number(value) < from || Number(value) > to) return `Write a number from ${from.toLocaleString('en-US')} to ${to.toLocaleString('en-US')}.`
  }
  return undefined
}
/** Something that is wrong or missing, and the row of the setting that it is about, if it has rows. */
export interface Need { readonly setting: string; readonly text: string; readonly row?: number; readonly place: string }
/** `errors` has what is wrong with each setting. A setting with rows says it for each of them. */
export const needsOf = (settings: readonly Setting[], errors: ReadonlyMap<string, string>, facts: Facts): Need[] => settings.flatMap((setting): Need[] => {
  const error = errors.get(setting.id), now = valueOf(setting, facts.values), { id, label } = setting
  if (error === undefined) return []
  const fields = setting.control === 'fields' && now.mode === 'fixed' ? now.value as readonly Field[] : [], wrong = fieldErrors(setting, fields)
  const rows = (setting.control === 'mapper' ? mappedBy(setting, facts) : fields.map((field, index) => ({ name: field.name, error: wrong[index] })))
    .flatMap((row, index) => row.error ? [{ setting: id, text: `${label}, ${row.name}: ${row.error}`, row: index, place: row.name || label }] : [])
  return rows.length ? rows : [{ setting: id, text: error.startsWith(label) ? error : `${label}: ${error}`, place: label }]
})
/** A setting without a fixed value starts empty, and that is only wrong if it is needed. */
const mayBeEmpty = (setting: Setting) => setting.modes !== undefined && !setting.needed
/** A variable of the first type can be used where the second is asked for. A list of any type is a list. */
export const fits = (from: string, to: string) => from === to || from === 'int' && to === 'long' || to === 'list' && from.startsWith('list<')

export function variableNow(name: string, context: Context): string | undefined {
  const variable = context.variables.find(item => item.name === name.trim())
  return variable && (variable.value === undefined ? variable.origin : `${variable.value}, ${variable.origin}`)
}

/** The C# that means the same as a fixed value, to start from when somebody changes to C#. */
export function asCode(setting: Setting, value: Fixed): string {
  if (typeof value === 'boolean') return String(value)
  if (setting.control === 'fields') return `[${(value as readonly Field[]).map(field => `new(${[field.name, field.type, ...field.format ? [field.format] : []].map(item => JSON.stringify(item)).join(', ')})`).join(', ')}]`
  if (Array.isArray(value)) return `[${value.map(item => JSON.stringify(item)).join(', ')}]`
  if (typeof value === 'object') return Object.keys(value).length ? `new() { ${Object.entries(value).map(([to, from]) => `[${JSON.stringify(to)}] = ${JSON.stringify(from)}`).join(', ')} }` : ''
  const text = value as string
  if (!text) return ''
  switch (setting.control) {
    case 'number': return text
    case 'choice': return `${setting.type}.${text}`
    case 'duration': return secondsOf(text) === undefined ? '' : `TimeSpan.FromSeconds(${secondsOf(text)})`
    default: return JSON.stringify(text)
  }
}

/** What an extension's method gets. A setting that is not fixed goes along as it is written, never as a guess,
 * and a value with an error is marked as one. */
export function draftOf(facts: Facts): DraftOf {
  const settings: Record<string, { value: unknown } | { written: string } | { wrong: string }> = {}, described: Record<string, { items: readonly TargetColumn[] }> = {}
  for (const setting of facts.step.settings) {
    if (!isShown(setting, facts.step, facts.values)) continue
    const now = valueOf(setting, facts.values)
    if (setting.control === 'mapper') { const items = columnsOf(setting, facts); if (items) described[setting.id] = { items } }
    if (now.mode !== 'fixed' && !now.text.trim() && mayBeEmpty(setting)) continue
    if (now.mode !== 'fixed') { settings[setting.id] = { written: now.text }; continue }
    if (setting.control === 'mapper') { settings[setting.id] = { value: { pairs: mappedBy(setting, facts).filter(row => row.from).map(row => ({ to: row.name, from: row.from })) } }; continue }
    if (setting.control === 'fields') { settings[setting.id] = { value: { columns: now.value } }; continue }
    if (now.value === '') continue
    if (typeof now.value === 'string' && errorOf(setting, facts)) { if (now.value.trim()) settings[setting.id] = { wrong: now.value }; continue }
    settings[setting.id] = { value: setting.control === 'number' ? Number(now.value) : setting.control === 'duration' ? secondsOf(now.value as string) : setting.control === 'columns' ? chosenOf(setting, now.value as readonly string[], facts) : now.value }
  }
  return { settings, described, incoming: facts.context.incoming }
}
// --- What is applied ---

export type Content = Omit<Saved, 'step'>
/** What the step holds if it is applied now. */
export const contentOf = (step: Step, values: Values, answers: DescribedBy): Content => ({
  values, described: Object.fromEntries(step.settings.flatMap(setting => { const asked = describedFor(setting, step, values), known = asked === undefined ? undefined : answers[answerKey(setting, asked)]; return known ? [[setting.id, known]] : [] }))
})
/** Whether two values say the same. The order of the names in an object means nothing, and neither does a name without a value. */
function alike(one: unknown, other: unknown): boolean {
  if (one === other || (one ?? null) === null && (other ?? null) === null) return true
  if (typeof one !== 'object' || typeof other !== 'object' || !one || !other || Array.isArray(one) !== Array.isArray(other)) return false
  const first = one as Record<string, unknown>, second = other as Record<string, unknown>
  return [...new Set([...Object.keys(first), ...Object.keys(second)])].every(name => alike(first[name], second[name]))
}
/** A setting that somebody changed and changed back is not changed, also if it now has its default written out. */
export const differ = (step: Step, one: Content, other: Content) => step.settings.some(setting => !alike(valueOf(setting, one.values), valueOf(setting, other.values)) || !alike(one.described[setting.id], other.described[setting.id]))

/** The value that a button gave, as the panel keeps it. Its shape was looked at before it came here. */
export function changedTo(setting: Setting, value: unknown): Fixed | undefined {
  if (value === undefined || value === null) return undefined
  return setting.control === 'fields' ? (value as { columns: readonly Field[] }).columns.map(({ name, type, format }) => ({ name, type, ...format ? { format } : {} })) : typeof value === 'number' ? String(value) : value as Fixed
}
