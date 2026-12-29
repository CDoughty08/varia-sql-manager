// The cascade of styles.css for one element, enough to check which rule wins a state (hovered, focused, forced colors).
import { stylesheetRules } from './css-rules'

const rules = stylesheetRules()
const forced = '@media (forced-colors: active)'

/** A selector list split at its top-level commas (`:not(a, b)` stays whole). */
export function selectorParts(list: string): string[] {
  const parts: string[] = []
  let depth = 0, part = ''
  for (const char of list) {
    if (char === ',' && depth === 0) { parts.push(part.trim()); part = ''; continue }
    if (char === '(') depth++
    if (char === ')') depth--
    part += char
  }
  return [...parts, part.trim()]
}
/** The plain selectors a list stands for: its parts, with every `:is()` replaced by each of its own (`*` by nothing). */
export function selectorAlternatives(list: string): string[] {
  return selectorParts(list).flatMap(part => {
    const start = part.indexOf(':is(')
    if (start < 0) return [part]
    let end = start + 4
    for (let depth = 1; depth > 0; end++) depth += part[end] === '(' ? 1 : part[end] === ')' ? -1 : 0
    return selectorParts(part.slice(start + 4, end - 1)).flatMap(inner => selectorAlternatives(part.slice(0, start) + (inner === '*' ? '' : inner) + part.slice(end)))
  })
}
/** A selector without its `:where()` parts, which add no specificity. */
function withoutWhere(selector: string): string {
  const start = selector.indexOf(':where(')
  if (start < 0) return selector
  let end = start + 7
  for (let depth = 1; depth > 0; end++) depth += selector[end] === '(' ? 1 : selector[end] === ')' ? -1 : 0
  return withoutWhere(selector.slice(0, start) + selector.slice(end))
}
/** Specificity of a selector, enough for styles.css: ids; classes, attributes and pseudo-classes (`:not()` and `:has()` count their argument, `:where()` nothing); types and pseudo-elements. */
export function specificity(selector: string): [number, number, number] {
  let a = 0, b = 0, c = 0
  const rest = withoutWhere(selector).replace(/:(?:not|has)\(([^)]*)\)/g, (_, inner: string) => {
    const most = selectorParts(inner).map(specificity).sort(compare).at(-1) ?? [0, 0, 0]
    a += most[0]; b += most[1]; c += most[2]; return ''
  }).replace(/\[[^\]]*\]/g, () => { b++; return '' }).replace(/::[\w-]+/g, () => { c++; return '' }).replace(/#[\w-]+/g, () => { a++; return '' })
    .replace(/[.:][\w-]+/g, () => { b++; return '' })
  c += rest.match(/[a-z][\w-]*/gi)?.length ?? 0
  return [a, b, c]
}
export const compare = (x: readonly number[], y: readonly number[]) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
/** Shorthands set the colour longhand the cascade below compares. */
const colorProperty: Record<string, string> = { background: 'background-color', outline: 'outline-color', border: 'border-color' }
/** Whether a `:not()` that names only classes, parts of them or a role leaves the element in. Any other `:not()` counts as a simple
 *  selector of its own, which the caller names, since the caller need not name every state an element is not in. */
function leavesIn(token: string, simple: readonly string[]): boolean {
  const names = /^:not\((.*)\)$/.exec(token)?.[1].split(/,\s*/) ?? []
  return names.length > 0 && names.every(name => /^\[(?:class\*|role)=|^\.[\w-]+(?: \*)?$/.test(name))
    && !names.some(name => simple.some(own => name.startsWith('[class') ? own.startsWith('.') && own.includes(/"(.*)"/.exec(name)![1]) : own === name))
}
/** Whether the element has an attribute that a selector names without a value, whatever the value. */
const present = (token: string, simple: readonly string[]) => /^\[[\w-]+\]$/.test(token) && simple.some(own => own.startsWith(`${token.slice(0, -1)}=`))
/** `work` once for each selector: the tests ask for the cascade of thousands of elements. */
function once(work: (selector: string) => string[]): (selector: string) => string[] {
  const done = new Map<string, string[]>()
  return selector => { let result = done.get(selector); if (!result) done.set(selector, result = work(selector)); return result }
}
const tokensOf = once(compound => compound.match(/:not\([^)]*\)|\[[^\]]*\]|::?[\w-]+|[.#][\w-]+|^[a-z][\w-]*|^\*/gi) ?? [])
const stepsOf = once(selector => selector.match(/\s*[>+~]\s*|\s+|(?:\[[^\]]*\]|\([^)]*\)|[^\s>+~[(])+/g) ?? [])
/** Whether a compound selector is made only of the given simple selectors (`*` is any element). */
function compoundApplies(compound: string, simple: readonly string[]): boolean {
  const tokens = tokensOf(compound)
  return tokens.join('') === compound && tokens.every(token => token === '*' || simple.includes(token) || present(token, simple) || leavesIn(token, simple))
}
const negations = [...new Set(rules.flatMap(({ selector }) => selector.match(/:not\([^()]*\)/g) ?? []))]
/** An element with every `:not()` of styles.css that holds for it, so that `computed` follows the rules that exclude other states too. */
export const withNegations = (simple: readonly string[]): string[] =>
  [...simple, ...negations.filter(negation => !simple.includes(negation) && !selectorParts(negation.slice(5, -1)).some(inner => compoundApplies(inner, simple)))]
/** A selector's compounds from the outermost down, each as its simple selectors; undefined when it holds more than those. */
export function selectorPath(selector: string): string[][] | undefined {
  const path = (selector.match(/(?:\[[^\]]*\]|\([^)]*\)|[^\s>+~[(])+/g) ?? []).map(compound => ({ compound, tokens: compound.match(/:not\([^)]*\)|\[[^\]]*\]|::?[\w-]+|[.#][\w-]+|^[a-z][\w-]*/gi) ?? [] }))
  return /[+~]/.test(selector.replace(/\[[^\]]*\]/g, '')) || path.some(({ compound, tokens }) => tokens.join('') !== compound) ? undefined : path.map(({ tokens }) => [...tokens])
}
/** Whether a selector applies to the last element of a path from the outermost named ancestor down, each the parent of the next. */
function applies(selector: string, path: ReadonlyArray<readonly string[]>): boolean {
  const steps = stepsOf(selector)
  const from = (step: number, element: number): boolean => {
    if (element < 0 || !compoundApplies(steps[step], path[element])) return false
    if (step === 0) return true
    const combinator = steps[step - 1].trim()
    if (combinator === '>') return from(step - 2, element - 1)
    return combinator === '' && path.slice(0, element).some((_, ancestor) => from(step - 2, ancestor))
  }
  return steps.length > 0 && from(steps.length - 1, path.length - 1)
}
interface Candidate { readonly selector: string; readonly needs: readonly string[]; readonly rank: [number, number, number]; readonly order: number; readonly layered: boolean; readonly forcedOnly: boolean; readonly conditional: boolean }
/** Every plain selector of the stylesheet that `computed` can apply, by one of the simple selectors it needs: an element is then
 *  checked only against those that name something of its path. Worked out once. */
let index: Map<string, Candidate[]> | undefined
function candidates(): Map<string, Candidate[]> {
  if (index) return index
  index = new Map()
  for (const [order, rule] of rules.entries()) {
    const layered = rule.at.at(-1)?.startsWith('@layer ') ?? false, at = layered ? rule.at.slice(0, -1) : rule.at
    // Other at-rules (a container's width) may or may not apply; these never do beside forced colors, or are no rules for an element.
    const others = at.filter(each => each !== forced)
    if (others.some(each => /^@(?:keyframes|font-face|property)|forced-colors: none/.test(each))) continue
    for (const part of selectorParts(rule.selector)) {
      const alternatives = selectorAlternatives(part)
      // `:is()` counts as its most specific argument, whichever one applies.
      const rank = alternatives.map(specificity).sort(compare).at(-1)!
      for (const selector of new Set(alternatives)) {
        const needs = [...new Set(stepsOf(selector).flatMap((step, place) => place % 2 ? [] : tokensOf(step)).filter(token => token !== '*' && !token.startsWith(':not(')))]
        const key = needs.find(token => token.startsWith('.')) ?? needs.find(token => token.startsWith('[')) ?? needs[0] ?? ''
        const same = index.get(key) ?? []
        same.push({ selector, needs, rank, order, layered, forcedOnly: at.includes(forced), conditional: others.length > 0 })
        index.set(key, same)
      }
    }
  }
  return index
}
/**
 * The cascade for one element: the declarations of every rule in styles.css whose selector is made only of the given simple
 * selectors (so `button:hover:not(:disabled)` applies to a hovered chip, `.dock-empty button` does not) and those of the
 * ancestors named, outermost first, at the top level or, with `forcedColors`, also inside the forced-colors block; the winner
 * by importance (that of a layer outranks the rest), then specificity, then order. With `conditional`, the rules in other at-rules,
 * such as a container query, count as well.
 */
export function computed(simple: readonly string[], forcedColors = false, ancestors: ReadonlyArray<readonly string[]> = [], conditional = false): Map<string, string> {
  const winners = new Map<string, { value: string; tier: number; rank: [number, number, number]; order: number }>()
  const path = [...ancestors, simple], all = path.flat(), named = new Set(['', ...all, ...all.map(token => token.replace(/^(\[[\w-]+)[~|^$*]?=.*$/, '$1]'))])
  for (const token of named) for (const { selector, needs, rank, order, layered, forcedOnly, conditional: depends } of candidates().get(token) ?? []) {
    if (forcedOnly && !forcedColors || depends && !conditional || !needs.every(need => named.has(need)) || !applies(selector, path)) continue
    for (const { property, value } of rules[order].declarations) {
      const name = colorProperty[property] ?? property, current = winners.get(name)
      const tier = value.endsWith('!important') ? layered ? 2 : 1 : layered ? -1 : 0
      const ahead = current ? tier - current.tier || compare(rank, current.rank) || order - current.order : 0
      if (ahead >= 0) winners.set(name, { value, tier, rank, order })
    }
  }
  return new Map([...winners].map(([name, { value }]) => [name, value]))
}
