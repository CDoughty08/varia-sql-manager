// What the panel works out from a description and the values, without drawing anything.
import type { Context, Described, DraftOf, Fixed, Incoming, Mapping, Setting, Step, TargetColumn, Values, Written } from '../../description'

const emptyOf = (setting: Setting): Fixed => {
  if (setting.default !== undefined) return typeof setting.default === 'boolean' ? setting.default : String(setting.default)
  switch (setting.control) {
    case 'switch': return false
    case 'columns': return []
    case 'mapper': return {}
    default: return ''
  }
}
export const valueOf = (setting: Setting, values: Values): Written => values[setting.id] ?? { mode: 'fixed', value: emptyOf(setting) }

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

export interface MappedColumn {
  readonly name: string
  readonly column?: TargetColumn
  readonly from: string
  readonly byHand: boolean
  /** Why it takes no value, now or ever. */
  readonly closed?: string
  readonly error?: string
}
export function mapColumns(mapping: Mapping, columns: readonly TargetColumn[] | undefined, incoming: readonly Incoming[], step: Step, values: Values): MappedColumn[] {
  const match = (name: string) => (incoming.find(item => item.name === name) ?? incoming.find(item => item.name.toLowerCase() === name.toLowerCase()))?.name ?? ''
  const known = (columns ?? []).map((column): MappedColumn => {
    const { name, openIf } = column
    const other = openIf && step.settings.find(item => item.id === openIf.setting), now = other && valueOf(other, values)
    const closed = column.closed ?? (openIf && now?.mode === 'fixed' && now.value !== openIf.value ? openIf.otherwise : undefined)
    const byHand = Object.hasOwn(mapping, name)
    if (closed) return { name, column, from: '', byHand: false, closed }
    const from = byHand ? mapping[name] : match(name)
    const error = from && !incoming.some(item => item.name === from) ? `No incoming column is called ${from}.`
      // Whether it is open depends on a value that is not known yet.
      : !from && !column.whenEmpty && !(openIf && now?.mode !== 'fixed') ? 'It must get a value.' : undefined
    return { name, column, from, byHand, error }
  })
  const named = new Set(known.map(row => row.name))
  const extra = Object.keys(mapping).filter(name => !named.has(name)).map((name): MappedColumn => ({
    name, from: mapping[name], byHand: true,
    error: columns ? `${name} is not a column there.` : mapping[name] && !incoming.some(item => item.name === mapping[name]) ? `No incoming column is called ${mapping[name]}.` : mapping[name] ? undefined : 'Pick the column that fills it.'
  }))
  return [...known, ...extra]
}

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

// --- Errors and values ---

export function errorOf(setting: Setting, facts: Facts): string | undefined {
  const now = valueOf(setting, facts.values)
  if (now.mode === 'variable') {
    if (!now.text.trim()) return 'Pick a variable.'
    const variable = facts.context.variables.find(item => item.name === now.text.trim())
    if (!variable) return `There is no variable called ${now.text.trim()}.`
    return fits(variable.type, setting.type) ? undefined : `${variable.name} is of type ${variable.type}. ${setting.type} is needed here.`
  }
  if (now.mode === 'code') return now.text.trim() ? undefined : 'Write an expression.'
  const { value } = now
  if (setting.control === 'mapper') {
    const wrong = mappedBy(setting, facts).filter(row => row.error).length
    return wrong ? `${wrong} ${wrong === 1 ? 'column needs' : 'columns need'} a look.` : undefined
  }
  if (setting.control === 'columns') {
    const chosen = value as readonly string[], map = facts.step.settings.find(item => item.id === setting.columnsOf?.map)
    if (setting.needed && !chosen.length) return 'Pick at least one column.'
    if (!map || valueOf(map, facts.values).mode !== 'fixed' || !columnsOf(map, facts)) return undefined
    const rows = mappedBy(map, facts), lost = chosen.find(name => !rows.some(row => row.name === name))
    if (lost !== undefined) return `There is no column called ${lost}.`
    const bare = setting.columnsOf?.onlyFilled ? chosen.find(name => !rows.find(row => row.name === name)?.from) : undefined
    return bare === undefined ? undefined : `${bare} gets no value in ${map.label}.`
  }
  if (typeof value !== 'string') return undefined
  if (!value.trim()) return setting.needed || setting.control === 'number' || setting.control === 'duration' ? `${setting.label} is needed.` : undefined
  if (setting.control === 'connection' && !facts.context.connections.some(item => item.name === value && item.kind === setting.kind)) return `The project has no connection called ${value} that fits here.`
  if (setting.control === 'choice' && !setting.choices?.some(item => item.value === value)) return `${value} is not one of the choices.`
  if (setting.control === 'duration' && secondsOf(value) === undefined) return 'Write a time such as 90 s, 5 min or 1 h 30 min.'
  if (setting.control === 'number') {
    if (!/^-?\d+$/.test(value.trim())) return 'Write a whole number.'
    const [from, to] = setting.range ?? [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]
    if (Number(value) < from || Number(value) > to) return `Write a number from ${from.toLocaleString('en-US')} to ${to.toLocaleString('en-US')}.`
  }
  return undefined
}
const fits = (from: string, to: string) => from === to || from === 'int' && to === 'long'

export function variableNow(name: string, context: Context): string | undefined {
  const variable = context.variables.find(item => item.name === name.trim())
  return variable && (variable.value === undefined ? variable.origin : `${variable.value}, ${variable.origin}`)
}

/** The C# that means the same as a fixed value, to start from when somebody changes to C#. */
export function asCode(setting: Setting, value: Fixed): string {
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(item => JSON.stringify(item)).join(', ')}]`
  if (typeof value === 'object') return Object.keys(value).length ? `new() { ${Object.entries(value).map(([to, from]) => `[${JSON.stringify(to)}] = ${JSON.stringify(from)}`).join(', ')} }` : ''
  const text = value as string
  if (!text) return ''
  switch (setting.control) {
    case 'number': return text
    case 'choice': return `${setting.type}.${text}`
    case 'duration': return `TimeSpan.FromSeconds(${secondsOf(text) ?? 0})`
    default: return JSON.stringify(text)
  }
}

/** What an extension's method gets. A setting that is not fixed goes along as it is written, never as a guess. */
export function draftOf(facts: Facts): DraftOf {
  const settings: Record<string, { value: unknown } | { written: string }> = {}, described: Record<string, { items: readonly TargetColumn[] }> = {}
  for (const setting of facts.step.settings) {
    if (!isShown(setting, facts.step, facts.values)) continue
    const now = valueOf(setting, facts.values)
    if (setting.control === 'mapper') { const items = columnsOf(setting, facts); if (items) described[setting.id] = { items } }
    if (now.mode !== 'fixed') { settings[setting.id] = { written: now.text }; continue }
    if (setting.control === 'mapper') { settings[setting.id] = { value: { pairs: mappedBy(setting, facts).filter(row => row.from).map(row => ({ to: row.name, from: row.from })) } }; continue }
    if (now.value === '' || setting.control !== 'columns' && errorOf(setting, facts)) continue
    settings[setting.id] = { value: setting.control === 'number' ? Number(now.value) : setting.control === 'duration' ? secondsOf(now.value as string) : now.value }
  }
  return { settings, described, incoming: facts.context.incoming }
}
