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
/** Whether a compound selector is made only of the given simple selectors (`*` is any element). */
function compoundApplies(compound: string, simple: readonly string[]): boolean {
  const tokens = compound.match(/:not\([^)]*\)|\[[^\]]*\]|::?[\w-]+|[.#][\w-]+|^[a-z][\w-]*|^\*/gi) ?? []
  return tokens.join('') === compound && tokens.every(token => token === '*' || simple.includes(token))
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
  const steps = selector.match(/\s*[>+~]\s*|\s+|(?:\[[^\]]*\]|\([^)]*\)|[^\s>+~[(])+/g) ?? []
  const from = (step: number, element: number): boolean => {
    if (element < 0 || !compoundApplies(steps[step], path[element])) return false
    if (step === 0) return true
    const combinator = steps[step - 1].trim()
    if (combinator === '>') return from(step - 2, element - 1)
    return combinator === '' && path.slice(0, element).some((_, ancestor) => from(step - 2, ancestor))
  }
  return steps.length > 0 && from(steps.length - 1, path.length - 1)
}
/** Each rule's selectors with their alternatives and specificity, read once for every element asked about. */
const selectors = rules.map(rule => selectorParts(rule.selector).map(part => {
  const alternatives = selectorAlternatives(part)
  // `:is()` counts as its most specific argument, whichever one applies.
  return { alternatives, rank: alternatives.map(specificity).sort(compare).at(-1)! }
}))
/**
 * The cascade for one element: the declarations of every rule in styles.css whose selector is made only of the given simple
 * selectors (so `button:hover:not(:disabled)` applies to a hovered chip, `.dock-empty button` does not) and those of the
 * ancestors named, outermost first, at the top level or, with `forcedColors`, also inside the forced-colors block; the winner
 * by specificity, then order.
 */
export function computed(simple: readonly string[], forcedColors = false, ancestors: ReadonlyArray<readonly string[]> = []): Map<string, string> {
  const winners = new Map<string, { value: string; rank: [number, number, number]; order: number }>()
  rules.forEach((rule, order) => {
    if (rule.at.length && !(forcedColors && rule.at.join(' ') === forced)) return
    for (const { alternatives, rank } of selectors[order]!) {
      if (!alternatives.some(alternative => applies(alternative, [...ancestors, simple]))) continue
      for (const { property, value } of rule.declarations) {
        const name = colorProperty[property] ?? property, current = winners.get(name)
        if (!current || compare(rank, current.rank) > 0 || (compare(rank, current.rank) === 0 && order >= current.order)) winners.set(name, { value, rank, order })
      }
    }
  })
  return new Map([...winners].map(([name, { value }]) => [name, value]))
}
