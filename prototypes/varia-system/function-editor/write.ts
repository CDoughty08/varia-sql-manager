// Turns a drawing into C#, or says what is wrong at which node. The C# follows from the wires, the containers and what was
// typed, never from where something stands. For each node it notes the place of its C#, so that a line leads back to the drawing.
import { csharpOf, fits, members, methods } from './library.ts'
import { inputsOf, isPure, outputName, outputsOf, startsHere, typeFrom, variableTypes, whole, type Drawing, type FunctionNode, type Input } from './model.ts'

/** Something wrong. Without a node it belongs to the Function itself. */
export interface Problem { readonly node?: string; readonly input?: string; readonly text: string }
/** Where the C# of a node stands, counted from 1. With `input` it is only the C# of that input. The end is behind the last character. */
export interface Place { readonly node: string; readonly input?: string; readonly line: number; readonly column: number; readonly endLine: number; readonly endColumn: number }
export interface Written { readonly problems: readonly Problem[]; readonly code?: string; readonly places: readonly Place[] }

const keywords = new Set('abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while'.split(' '))
const isName = (text: string | undefined): text is string => !!text && /^[A-Za-z_]\w{0,99}$/.test(text) && !keywords.has(text)
/** Every record of C# has these members, so no column can have their names. The compiler makes some others that begin with get_, set_ or op_. */
const ofRecords = new Set(['Clone', 'Deconstruct', 'EqualityContract', 'Equals', 'GetHashCode', 'GetType', 'MemberwiseClone', 'PrintMembers', 'ReferenceEquals', 'ToString'])
/** The types and the method that the C# uses by name. A Function with such a name would hide them. */
const ofTypes = new Set(['Line', 'Row', 'OnRow', 'IOutput', 'Sum', 'Sql', 'CancellationToken', ...methods.map(method => method.name.split('.')[0]!), ...Object.keys(members)])
const quoted = (name: string) => `"${name}"`
/** The names that a piece of C# may read. Text in quotes counts too, which is only ever too careful. */
const namesIn = (code: string) => new Set([...code.matchAll(/(?<![\w.])[A-Za-z_]\w*/g)].map(([name]) => name))
export const className = (name: string): string => name.split(/[^A-Za-z0-9]+/).filter(Boolean).map(part => part[0]!.toUpperCase() + part.slice(1)).join('')

/** What runs after what in each container, from its first node on. */
export function chainOf(index: Drawing, parent: string | undefined): { readonly chain: readonly FunctionNode[]; readonly problems: readonly Problem[] } {
  const all = index.children(parent).filter(node => !isPure(node)), { wires } = index.graph, problems: Problem[] = []
  const before = (id: string) => wires.filter(wire => wire.to === id), after = (id: string) => wires.filter(wire => wire.from === id)
  const heads = all.filter(node => !before(node.id).length), start = all.find(startsHere) ?? (heads.length === 1 ? heads[0] : undefined)
  if (all.some(startsHere)) for (const node of heads) if (node !== start) problems.push({ node: node.id, text: 'No white wire leads here, so it never runs.' })
  if (!all.some(startsHere) && heads.length > 1) for (const node of heads) problems.push({ node: node.id, text: 'It is not clear what runs first here. Join these nodes with a white wire.' })
  for (const node of all) {
    if (after(node.id).length > 1) problems.push({ node: node.id, text: 'Two white wires leave it. A Function does one thing after another.' })
    if (before(node.id).length > 1) problems.push({ node: node.id, text: 'Two white wires lead here. A Function does one thing after another.' })
  }
  const chain: FunctionNode[] = [], seen = new Set<string>()
  for (let at = start; at && !seen.has(at.id); at = index.byId.get(after(at.id)[0]?.to ?? '')) { seen.add(at.id); chain.push(at) }
  // What has no first node behind it goes round in a circle.
  const known = new Set(seen)
  for (const head of heads) for (let at: FunctionNode | undefined = head; at && !(known.has(at.id) && at !== head); at = index.byId.get(after(at.id)[0]?.to ?? '')) known.add(at.id)
  if (!problems.length) for (const node of all) if (!known.has(node.id)) problems.push({ node: node.id, text: 'The white wires go in a circle here.' })
  return { chain, problems }
}

/** The value of an input: from its wire, or what was typed. */
interface Value { readonly input: Input; readonly wire?: { readonly from: FunctionNode; readonly port: string }; readonly text?: string }

export function writeFunction(index: Drawing): Written {
  const { graph } = index, { signature } = graph, problems: Problem[] = [], say = (text: string, node?: FunctionNode, input?: string) => { problems.push({ ...node && { node: node.id }, ...input !== undefined && { input }, text }) }
  const event = graph.nodes.find(node => node.what === 'event'), chains = new Map<string | undefined, readonly FunctionNode[]>()

  // --- What it takes and gives ---
  if (!className(graph.name) || !isName(className(graph.name))) say('The Function needs a name that begins with a letter.')
  else if (ofTypes.has(className(graph.name))) say(`The Function cannot be called ${quoted(graph.name)}, because its C# uses the name ${quoted(className(graph.name))} for something else.`)
  for (const [what, list] of [['takes', signature.takes], ['gives', signature.gives]] as const) {
    for (const { name, type } of list) {
      if (!isName(name)) say(`A column that it ${what} has no name that C# can use: ${quoted(name)}.`)
      else if (ofRecords.has(name) || /^(get|set|op)_/.test(name) || name === 'Line' || (what === 'gives' && name === 'Row')) say(`A column that it ${what} cannot be called ${quoted(name)}, because its C# uses that name for something else.`)
      if (!csharpOf(type)) say(`The column ${quoted(name)} has the type ${quoted(type)}, which this proof does not know.`)
    }
    if (new Set(list.map(column => column.name)).size !== list.length) say(`Two columns that it ${what} have the same name.`)
  }
  const outside = [event?.fields.row ?? 'line', 'rows', 'stop', ...signature.results]
  for (const name of outside) if (!isName(name)) say(`C# cannot use the name ${quoted(name)}.`)
  if (new Set(outside).size !== outside.length) say('Two of its inputs, outputs and results have the same name.')

  // --- The order ---
  if (!event) say('Nothing starts it yet. Add On row.')
  for (const other of graph.nodes) if (other.what === 'event' && other !== event) say('A Function has only one On row.', other)
  for (const parent of [undefined, ...graph.nodes.filter(node => node.kind === 'container').map(node => node.id)]) {
    const { chain, problems: wrong } = chainOf(index, parent)
    chains.set(parent, chain)
    if (parent !== undefined || event) problems.push(...wrong)
    if (parent !== undefined && !chain.some(node => !startsHere(node)) && !wrong.length) say('Nothing is in it.', index.byId.get(parent)!)
  }

  // --- The values ---
  const values = new Map<string, Value[]>(), readers = new Map<string, FunctionNode[]>()
  for (const node of graph.nodes) {
    values.set(node.id, inputsOf(graph, node).map((input): Value => {
      const wire = index.valueInto(node.id, input.name), text = node.fields[input.name]?.trim(), from = wire && index.byId.get(wire.from)
      const label = /\w/.test(input.label) ? quoted(input.label) : 'It'
      if (!wire || !from) {
        if (!text) say(`${label} needs a value: a wire, or C#.`, node, input.name)
        else if (/[;\r\n]|\/\/|\/\*/.test(text.replace(/"(?:[^"\\]|\\.)*"/g, ''))) say(`${label} takes one value, without a semicolon or a comment.`, node, input.name)
        return { input, ...text && { text } }
      }
      if (!outputsOf(graph, from).some(output => output.name === wire.port)) say(`${quoted(from.name)} no longer gives ${quoted(wire.port)}.`, node, input.name)
      else if (!fits(typeFrom(index, wire), input.type)) say(`${label} takes ${input.type === 'list' ? 'a list' : input.type}, and the wire brings ${typeFrom(index, wire)}.`, node, input.name)
      const list = readers.get(from.id); if (list) list.push(node); else readers.set(from.id, [node])
      return { input, wire: { from, port: wire.port } }
    }))
    const { fields, what } = node
    if (what === 'variable' && !isName(fields.name)) say('The variable needs a name that C# can use.', node)
    if (what === 'variable' && !variableTypes.some(type => type === fields.type)) say('The variable needs a type.', node)
    if (what === 'each' && !isName(fields.item)) say('The item needs a name that C# can use.', node)
    for (const name of [what === 'variable' && fields.name, what === 'each' && fields.item]) if (name && outside.includes(name)) say(`${quoted(name)} is already the name of something that the Function takes or gives.`, node)
    if (what === 'call' && !methods.some(method => method.name === fields.method)) say(`There is no ${fields.method}.`, node)
    if (what === 'add' && !signature.results.includes(fields.result ?? '')) say(fields.result ? `The Function has no result ${quoted(fields.result)}.` : 'Choose a result.', node)
    if (isPure(node) && !graph.values.some(wire => wire.from === node.id)) say('Nothing reads its value. Join it, or delete it.', node)
  }

  // --- When a node that only computes runs: once, just before its first reader ---
  const position = (node: FunctionNode) => (chains.get(node.parent) ?? []).indexOf(node), anchors = new Map<string, FunctionNode | undefined>()
  /** The statement that a node stands before, or nothing if there is none. */
  const anchorOf = (node: FunctionNode): FunctionNode | undefined => {
    if (!isPure(node)) return node
    if (anchors.has(node.id)) return anchors.get(node.id)
    anchors.set(node.id, undefined)
    const at = [...new Set(readers.get(node.id) ?? [])].map(anchorOf).filter(item => item !== undefined)
    let best = at[0]
    for (const next of at.slice(1)) { const pair = best === next ? undefined : index.joined(best!.id, next.id), sides = pair?.map(id => index.byId.get(id)!); if (sides) best = position(sides[0]!) <= position(sides[1]!) ? sides[0]! : sides[1]!; else if (best !== next) best = index.depth(best!.id) < index.depth(next.id) ? best : next }
    anchors.set(node.id, best)
    return best
  }
  const inside = (node: FunctionNode, loop: string) => node.parent === loop || index.path(node.id).some(around => around.id === loop)
  /** Whether the white wires lead to a node at all. If not, that is the problem to tell, and not what follows from it. */
  const reached = (node: FunctionNode): boolean => position(node) >= 0 && (node.parent === undefined || reached(index.byId.get(node.parent)!))
  const within = (node: FunctionNode) => index.within(node.id) as FunctionNode[]
  /** The names that a node reads, also through the nodes that only compute and whose values reach it. */
  const namesOf = (node: FunctionNode): Set<string> => {
    const names = new Set<string>(), seen = new Set([node])
    // A set that grows while it is walked also takes in what was added, and a circle ends.
    for (const at of seen) for (const { text, wire } of values.get(at.id)!) { for (const name of namesIn(text ?? '')) names.add(name); if (wire && isPure(wire.from)) seen.add(wire.from) }
    return names
  }
  for (const node of graph.nodes) {
    const anchor = anchorOf(node)
    if (isPure(node) && readers.has(node.id) && !anchor) say('The values go in a circle here.', node)
    if (!anchor) continue
    for (const { input, wire } of values.get(node.id)!) if (wire?.from.what === 'turn' && !inside(anchor, wire.from.parent!))
      say(`${quoted(outputName(index, wire.from, wire.port))} is only known inside ${quoted(index.byId.get(wire.from.parent!)!.name)}, and its value is needed outside.`, node, input.name)
    if (node.what === 'set') {
      const own = node.fields.variable, known = [...index.path(node.id).map(around => around.id), node.id].some(id => { const at = index.byId.get(id)!, chain = chains.get(at.parent) ?? []; return chain.slice(0, Math.max(0, chain.indexOf(at))).some(other => other.what === 'variable' && other.fields.name === own) })
      if (!own) say('Choose a variable.', node); else if (!known && reached(node)) say(`No variable ${quoted(own)} is known here.`, node)
    }
    if (!isPure(node)) continue
    // Two readers get the same value. If a variable in it could change in between, somebody has to say which value is meant.
    const names = namesOf(node)
    for (const reader of new Set(readers.get(node.id))) {
      const last = anchorOf(reader)
      if (!last || last === anchor) continue
      const chain: readonly FunctionNode[] = chains.get(anchor.parent) ?? [], end = chain.find(item => item === last || inside(last, item.id))
      if (!end || !chain.includes(anchor)) continue
      // A container reads its own input before anything in it runs.
      const between = [...chain.slice(chain.indexOf(anchor), chain.indexOf(end)), ...end === last ? [] : [end]].flatMap(within)
      const change = between.find(item => item.what === 'set' && names.has(item.fields.variable ?? ''))
      if (change) { say(`${quoted(change.fields.variable!)} can change before ${quoted(reader.name)} reads this value. Give ${quoted(reader.name)} a ${quoted(node.name)} of its own.`, node); break }
    }
  }
  if (problems.length || !event) return { problems, places: [] }

  // --- The C# ---
  const lines: string[] = [], places: Place[] = [], locals = new Map<string, string>()
  const taken = new Set([...outside, ...graph.nodes.flatMap(node => [node.fields.name, node.fields.item, ...[...values.get(node.id)!].flatMap(value => [...namesIn(value.text ?? '')])])])
  /** One line. A part with a node keeps where it stands. */
  type Part = string | { readonly node: FunctionNode; readonly input?: string; readonly parts: readonly Part[] }
  let depth = 0
  const write = (...parts: readonly Part[]) => {
    let text = '    '.repeat(depth)
    const put = (part: Part) => {
      if (typeof part === 'string') { text += part; return }
      const line = lines.length + 1, column = text.length + 1
      part.parts.forEach(put)
      places.push({ node: part.node.id, ...part.input !== undefined && { input: part.input }, line, column, endLine: line, endColumn: text.length + 1 })
    }
    parts.forEach(put)
    lines.push(text.trimEnd())
  }
  const codeOf = (node: FunctionNode, port: string) => {
    if (node.what === 'call') return locals.get(node.id)!
    const own = node.what === 'event' ? node.fields.row! : index.byId.get(node.parent!)!.fields.item!
    return port === whole ? own : `${own}.${port}`
  }
  const code = (node: FunctionNode, name: string): Part => { const { wire, text } = values.get(node.id)!.find(value => value.input.name === name)!; return { node, input: name, parts: [wire ? codeOf(wire.from, wire.port) : text!] } }
  /** The nodes that only compute and that a statement or something in it reads, each after those that it reads itself. */
  const computed = (node: FunctionNode, seen: Set<FunctionNode>): Set<FunctionNode> => {
    for (const { wire } of values.get(node.id)!) if (wire && isPure(wire.from) && !seen.has(wire.from)) { computed(wire.from, seen); seen.add(wire.from) }
    if (node.kind === 'container') for (const child of chains.get(node.id)!) computed(child, seen)
    return seen
  }
  const all = (node: FunctionNode, ...parts: readonly Part[]): Part => ({ node, parts })
  const block = (parent: string | undefined) => {
    const statements = chains.get(parent)!.filter(node => !startsHere(node))
    statements.forEach((node, at) => {
      if (at && (node.kind === 'container' || statements[at - 1]!.kind === 'container')) write()
      for (const call of computed(node, new Set())) {
        if (anchorOf(call) !== node) continue
        const method = methods.find(item => item.name === call.fields.method)!
        let name = method.as
        for (let count = 2; taken.has(name); count++) name = `${method.as}${count}`
        taken.add(name); locals.set(call.id, name)
        write(all(call, `${method.gives} ${name} = ${method.name}(`, ...method.takes.flatMap(({ name }, at) => [at ? ', ' : '', code(call, name)]), ');'))
      }
      const { fields } = node
      switch (node.what) {
        case 'variable': write(all(node, `${fields.type} ${fields.name} = `, code(node, 'value'), ';')); break
        case 'set': write(all(node, `${fields.variable} = `, code(node, 'value'), ';')); break
        case 'add': write(all(node, `${fields.result}.Add(`, code(node, 'value'), ');')); break
        case 'send': write(all(node, `rows.Send(new(${event.fields.row}`, ...signature.gives.flatMap(({ name, type }): Part[] => {
          const [, precision, scale] = type.match(/^decimal\((\d+),(\d+)\)$/) ?? []
          return precision === undefined ? [`, ${name}: `, code(node, name)] : [`, ${name}: Sql.Decimal(`, code(node, name), `, ${precision}, ${scale})`]
        }), '));')); break
        case 'if': case 'each': {
          write(all(node, ...node.what === 'if' ? ['if (', code(node, 'condition'), ')'] : [`foreach (${fields.of ?? 'var'} ${fields.item} in `, code(node, 'in'), ')']))
          write('{'); depth++
          if (node.what === 'each') write('stop.ThrowIfCancellationRequested();')
          block(node.id)
          depth--; write(`} // ${node.what === 'if' ? 'if' : fields.item}`)
        }
      }
    })
  }
  const columns = (list: Drawing['graph']['signature']['takes']) => list.map(({ name, type }) => `${csharpOf(type)} ${name}`).join(', ')
  write(`// Written by Rune from the Function ${graph.name}. Read only: change the drawing instead.`)
  write('namespace Varia.Proof.FunctionEditor;'); write()
  write(`public static class ${className(graph.name)}`); write('{'); depth++
  write(`public sealed record Line(${columns(signature.takes)});`)
  write(`public sealed record Row(${[`Line Line`, columns(signature.gives)].filter(Boolean).join(', ')});`); write()
  write(all(event, `public static void OnRow(Line ${event.fields.row}, IOutput<Row> rows, ${signature.results.map(name => `Sum ${name}, `).join('')}CancellationToken stop)`))
  write('{'); depth++
  block(undefined)
  depth--; write('}'); depth--; write('}')
  // The larger place first, so that the smallest one around a position is the last that fits.
  places.sort((a, b) => a.line - b.line || a.column - b.column || b.endColumn - a.endColumn)
  return { problems, code: `${lines.join('\n')}\n`, places }
}
