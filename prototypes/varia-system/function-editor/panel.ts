// The panel beside the canvas: the fields of the selected node, or what the Function takes and gives if none is selected.
// Every field takes its value over when somebody leaves it or presses Enter.
import { planField, planSignature, type Plan } from './edit.ts'
import { inputsOf, kinds, outputName, variableTypes, type Drawing, type Signature } from './model.ts'

export interface PanelOptions {
  readonly root: HTMLElement
  index(): Drawing
  selected(): string | undefined
  take(plan: Plan): void
  rename(name: string): void
  /** Goes back to the canvas. */
  back(): void
}
/** One value. With `choices` it is one of a few, which all show at once. */
interface Field { readonly key: string; readonly label: string; readonly value: string; readonly code?: boolean; readonly choices?: readonly string[]; set(value: string): void }
interface Part { readonly title?: string; readonly note?: string; readonly fields?: readonly Field[]; readonly button?: { readonly key: string; readonly label: string; go(): void } }

function make<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, attributes: Record<string, string> = {}): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props)
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value)
  return element
}

export class Panel {
  private readonly options: PanelOptions
  private shape = ''
  private setters = new Map<string, (value: string) => void>()
  constructor(options: PanelOptions) {
    this.options = options
    const { root } = options
    root.addEventListener('submit', event => event.preventDefault())
    root.addEventListener('change', event => { const field = event.target as HTMLInputElement; this.setters.get(field.name)?.(field.value.trim()) })
    root.addEventListener('keydown', event => {
      const field = event.target as HTMLElement
      if (event.key === 'Escape' || (event.key === 'Enter' && field.matches('input'))) { event.preventDefault(); field.blur(); options.back() }
      event.stopPropagation()
    })
    // A press on the canvas selects something else at once, so what was typed is taken over before that.
    addEventListener('pointerdown', event => { const field = document.activeElement as HTMLElement | null; if (field && root.contains(field) && !root.contains(event.target as Node)) field.blur() }, true)
  }
  focus(): void { const first = this.options.root.querySelector<HTMLInputElement>('input, button'); first?.focus(); if (first?.type === 'text') first.select() }

  show(): void {
    const { root, index, selected } = this.options, id = selected(), node = id === undefined ? undefined : index().byId.get(id)
    const parts = node ? this.ofNode(node.id) : this.ofFunction(), fields = parts.flatMap(part => part.fields ?? []), names = [...root.querySelectorAll('[data-text]')]
    // The fields stay the same elements while only their values differ, so that Tab goes on from where it is.
    const shape = JSON.stringify([id, parts.map(({ title, note, fields, button }) => [!title, !note, button?.key, fields?.map(field => [field.key, field.label, field.choices])])])
    this.setters = new Map(fields.map(field => [field.key, value => { field.set(value) }]))
    if (shape !== this.shape) {
      const focused = (document.activeElement as HTMLElement | null)?.dataset.key, inside = root.contains(document.activeElement)
      this.shape = shape
      root.replaceChildren(...parts.flatMap(({ title, note, fields, button }): HTMLElement[] => {
        const go = button && make('button', { type: 'button', textContent: button.label }, { 'data-key': button.key }), line = make('div', { className: 'line' })
        go?.addEventListener('click', () => { button!.go() })
        line.append(...go ? [go] : [])
        return [...title ? [make('h3', { textContent: title }, { 'data-text': '' })] : [], ...note ? [make('p', { textContent: note }, { 'data-text': '' })] : [], ...(fields ?? []).map(field => this.line(field)), ...go ? [line] : []]
      }))
      if (inside) (root.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused ?? '')}"]`) ?? root.querySelector<HTMLElement>('input'))?.focus()
    } else for (const [at, text] of parts.flatMap(({ title, note }) => [title, note].filter(item => item !== undefined)).entries()) if (names[at]!.textContent !== text) names[at]!.textContent = text
    for (const field of fields) for (const input of root.querySelectorAll<HTMLInputElement>(`input[name="${CSS.escape(field.key)}"]`)) {
      if (input.type === 'radio') input.checked = input.value === field.value
      else if (input.value !== field.value) input.value = field.value
    }
  }
  private line({ key, label, code, choices }: Field): HTMLElement {
    const name = make('span', { textContent: label })
    if (!choices) {
      const line = make('label')
      line.append(name, make('input', { type: 'text', name: key, spellcheck: false, autocomplete: 'off', maxLength: 400, className: code ? 'code' : '' }, { 'data-key': key }))
      return line
    }
    const line = make('div', { className: 'line' }, { role: 'radiogroup', 'aria-label': label })
    line.append(name, ...choices.length ? choices.map(choice => { const one = make('label', { className: 'choice' }); one.append(make('input', { type: 'radio', name: key, value: choice }, { 'data-key': `${key}=${choice}` }), choice); return one }) : [make('em', { textContent: 'There is none yet' })])
    return line
  }

  private ofNode(id: string): Part[] {
    const index = this.options.index(), { graph } = index, node = index.byId.get(id)!, { what, fields } = node
    const field = (name: string, label: string, more: Partial<Field> = {}): Field => ({ key: name, label, value: fields[name] ?? '', set: value => { this.options.take(planField(this.options.index().graph, id, name, value)) }, ...more })
    const own: Field[] = what === 'event' ? [field('row', 'Row is called')]
      : what === 'variable' ? [field('name', 'Name'), field('type', 'Type', { choices: variableTypes })]
        : what === 'set' ? [field('variable', 'Variable', { choices: [...new Set([...graph.nodes.filter(other => other.what === 'variable').map(other => other.fields.name ?? ''), fields.variable ?? ''].filter(Boolean))] })]
          : what === 'each' ? [field('item', 'Item is called')]
            : what === 'add' ? [field('result', 'Result', { choices: [...new Set([...graph.signature.results, fields.result ?? ''].filter(Boolean))] })] : []
    // What is typed in hides it on the pin.
    const joined = inputsOf(graph, node).flatMap(({ name, rounded }) => rounded ? [`${name} is ${rounded}, a half away from zero`] : [])
    const inputs = inputsOf(graph, node).flatMap((input): Field[] => {
      const wire = index.valueInto(id, input.name), from = wire && index.byId.get(wire.from)
      if (from) { joined.push(`${input.name} comes by a wire: ${outputName(index, from, wire.port)} of ${from.name}`); return [] }
      return [field(input.name, input.name, { code: true })]
    })
    return [{ title: node.name, note: kinds[what].about }, { fields: [...own, ...inputs] }, ...joined.map(note => ({ note }))]
  }
  private ofFunction(): Part[] {
    const { graph } = this.options.index(), { signature } = graph
    const change = (next: Partial<Signature>, renamed?: Parameters<typeof planSignature>[3]) => { const now = this.options.index().graph; this.options.take(planSignature(now, { ...now.signature, ...next }, [], renamed)) }
    const columns = (side: 'takes' | 'gives') => signature[side].flatMap((column, at): Field[] => [
      { key: `${side}-${at}-name`, label: `Column ${at + 1}`, value: column.name, set: name => {
        const now = this.options.index().graph.signature[side]
        // An empty name takes the column away. A name that is there already would mix up the wires of the two.
        if (!name) { change({ [side]: now.filter((_, place) => place !== at) }); return }
        if (now.some((other, place) => place !== at && other.name === name)) { this.options.take({ refused: `There is a column "${name}" already.` }); this.show(); return }
        change({ [side]: now.map((other, place) => place === at ? { ...other, name } : other) }, now[at]!.name ? { side, from: now[at]!.name, to: name } : undefined)
      } },
      { key: `${side}-${at}-type`, label: 'Type', value: column.type, set: type => { change({ [side]: this.options.index().graph.signature[side].map((other, place) => place === at ? { ...other, type } : other) }) } }
    ])
    const more = (key: string, label: string, go: () => void) => ({ button: { key, label, go: () => { go(); [...this.options.root.querySelectorAll<HTMLElement>(`input[data-key^="${key}"]`)].at(-1 - Number(key !== 'result'))?.focus() } } })
    return [
      { title: 'The Function', fields: [{ key: 'name', label: 'Name', value: graph.name, set: (name: string) => { this.options.rename(name) } }] },
      { title: 'Each row that comes in has', fields: columns('takes') }, more('takes', 'Add a column to what comes in', () => { change({ takes: [...this.options.index().graph.signature.takes, { name: '', type: 'int' }] }) }),
      { title: 'Each row that goes out has, beside those', fields: columns('gives') }, more('gives', 'Add a column to what goes out', () => { change({ gives: [...this.options.index().graph.signature.gives, { name: '', type: 'int' }] }) }),
      { title: 'Results, added up over all rows', fields: signature.results.map((result, at) => ({ key: `result-${at}`, label: 'Name', value: result, set: (name: string) => {
        const now = this.options.index().graph.signature.results
        change({ results: name ? now.map((other, place) => place === at ? name : other) : now.filter((_, place) => place !== at) })
      } })) }, more('result', 'Add a result', () => { change({ results: [...this.options.index().graph.signature.results, ''] }) })
    ]
  }
}
