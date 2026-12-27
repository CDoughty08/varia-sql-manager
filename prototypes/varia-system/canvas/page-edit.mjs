// Does one list of edits twice, with real input events of Electron: once only by mouse and once only by keyboard. Both have
// to end in the same graph, and to go back to the first one and forth to the last one again.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

// `at` is where the first one of `ids` ends, from the corner of its new container. `asks` is every kind of warning that the
// question has to show, and no other. `answer` is the choice that is taken.
const edits = [
  { name: 'a step five containers deep, into a loop', do: 'move', ids: ['count-reservations'], into: 'one-part-of-reservations', at: [48, 264], asks: ['wire', 'when'], answer: 'Move it' },
  { name: 'two steps for rows out of their Data Flow', do: 'move', ids: ['price-line-3', 'look-up-the-shelf-2'], into: 'one-part-of-reservations', asks: ['wire', 'when'], answer: 'Move it and join' },
  { name: 'a container out of a loop, two levels up', do: 'move', ids: ['price-and-load-batches'], into: 'batches', at: [760, 532], asks: ['when'], answer: 'Move it anyway' },
  { name: 'two steps from one container into another', do: 'move', ids: ['archive-locations', 'clear-old-locations'], into: 'deliveries', at: [512, 468], asks: ['wire', 'when'], answer: 'Move it and remove' },
  { name: 'a step within its container', do: 'move', ids: ['count-stock-moves'], into: 'stock-moves', at: [264, 592] },
  { name: 'a wire for the order', do: 'join', from: 'count-stock-moves', to: 'archive-stock-moves' },
  { name: 'the wire of a Stage goes', do: 'cut', wire: 'keep-deliveries=>clean-deliveries', at: 'keep-deliveries' },
  { name: 'a wire over the edges of three containers', do: 'join', from: 'keep-deliveries', to: 'clean-deliveries' },
  { name: 'a wire from the second output of a step, without a Stage', do: 'join', from: 'clean-stock-counts', port: 'rejected', to: 'write', refused: true },
  { name: 'a wire for the order that would cross two edges', do: 'join', from: 'check-locations', to: 'find-new-returns-to-supplier', asks: ['refused'], answer: 'Join "Locations"' },
  { name: 'a step away from its variable', do: 'move', ids: ['merge-stock-counts'], into: 'stock-moves', at: [528, 604], asks: ['wire', 'variable', 'when'], answer: 'Move it and join' },
  { name: 'a step in the middle goes, and the gap closes', do: 'delete', ids: ['tidy-locations'], asks: ['wire'], answer: 'Delete it and close' },
  { name: 'a container goes with all that is in it', do: 'delete', ids: ['extract-stock-moves'], asks: ['wire', 'when'], answer: 'Only delete' },
  { name: 'open full size', do: 'open', id: 'returns-to-supplier' },
  { name: 'full size: a step that stays beside the loop', do: 'move', ids: ['count-returns-to-supplier'], into: 'for-each-part-of-returns-to-supplier', asks: ['wire', 'when'], answer: 'Leave it' },
  { name: 'full size: two steps into a loop', do: 'move', ids: ['archive-returns-to-supplier', 'clear-old-returns-to-supplier'], into: 'for-each-part-of-returns-to-supplier', at: [16, 264], asks: ['wire', 'when'], answer: 'Move it' },
  { name: 'full size: a wire', do: 'join', from: 'check-returns-to-supplier', to: 'merge-returns-to-supplier' },
  { name: 'full size: a wire goes', do: 'cut', wire: 'check-returns-to-supplier>extract-returns-to-supplier', at: 'check-returns-to-supplier' },
  { name: 'full size: a step goes', do: 'delete', ids: ['find-new-returns-to-supplier'] },
  { name: 'full size: a step out of the container', do: 'move', ids: ['count-returns-to-supplier'], into: 'north-store', asks: ['wire'], answer: 'Move it and join' },
  { name: 'back to the graph', do: 'back' }
]

export async function checkEdits({ open }) {
  const cases = [], check = (name, passed, detail) => { cases.push({ name, passed: Boolean(passed), ...detail && { detail: String(detail).slice(0, 700) } }) }
  const command = process.platform === 'darwin' ? 'meta' : 'control', ends = {}
  for (const by of ['mouse', 'keyboard']) {
    const window = await open({ steps: 500 }), page = window.webContents
    window.focus(); page.focus()
    ends[by] = await doAll({ by, page, check, command })
    window.destroy()
  }
  const { mouse, keyboard } = ends
  check('mouse and keyboard end in the same graph', mouse === keyboard, difference(mouse, keyboard))
  return cases
}

const difference = (a, b) => {
  const [one, two] = [a, b].map(text => new Map([...JSON.parse(text).nodes, ...JSON.parse(text).wires, ...JSON.parse(text).variables].map(item => [item.id, JSON.stringify(item)])))
  return [...new Set([...one.keys(), ...two.keys()])].filter(id => one.get(id) !== two.get(id)).slice(0, 4).map(id => `${one.get(id)} / ${two.get(id)}`).join('; ')
}

async function doAll({ by, page, check, command }) {
  const mouse = by === 'mouse'
  const run = code => page.executeJavaScript(`(async () => { const { canvas, editing } = window.proof, { index } = window.proof; const frames = async count => { while (count--) await new Promise(requestAnimationFrame) }; ${code} })()`)
  const until = async (code, most = 600) => run(`for (let at = 0; at < ${most}; at++) { if (${code}) return true; await frames(1) } return false`)
  const text = JSON.stringify, sorted = '(graph => JSON.stringify({ nodes: graph.nodes.toSorted((a, b) => a.id < b.id ? -1 : 1).map(item => Object.fromEntries(Object.entries(item).sort())), wires: graph.wires.toSorted((a, b) => a.id < b.id ? -1 : 1), variables: graph.variables }))(editing.history.graph)'
  const shot = async name => { await run('await frames(30)'); writeFileSync(join(process.env.VARIA_PROOF_OUT, `edit-${by}-${name}.png`), (await page.capturePage()).toPNG()) }

  // What this pass may use: the mouse one no key, and the keyboard one nothing else.
  await run(`window.used = { key: 0, pointer: 0 }; addEventListener('keydown', () => { window.used.key++ }, true); // The real mouse of the computer may lie over the window and send a move, but it presses nothing.
      for (const type of ['pointerdown', 'wheel']) addEventListener(type, () => { window.used.pointer++ }, true)`)
  // A button is pressed by the character of Enter, which a real key sends too.
  const key = (keyCode, ...modifiers) => { page.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); if (keyCode === 'Return') page.sendInputEvent({ type: 'char', keyCode }); page.sendInputEvent({ type: 'keyUp', keyCode, modifiers }) }
  const pointer = (type, { x, y }, ...modifiers) => page.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: type === 'mouseMove' ? 0 : 1, modifiers })
  const click = (at, ...modifiers) => { pointer('mouseMove', at); pointer('mouseDown', at, ...modifiers); pointer('mouseUp', at, ...modifiers) }
  const drag = async (from, to) => {
    pointer('mouseMove', from); pointer('mouseDown', from)
    // First away from there, because less than 4 points would count as a click.
    pointer('mouseMove', { x: from.x + 12, y: from.y + 12 }, 'leftButtonDown')
    // The browser joins the moves of one frame.
    await run('await frames(2)')
    for (const part of [0.1, 0.5, 0.9, 1]) pointer('mouseMove', { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part }, 'leftButtonDown')
    pointer('mouseUp', to)
  }

  // --- By mouse ---

  /** Brings boxes into the view as somebody would by zoom and pan, at a size where a point of the screen is a whole place. */
  const view = (...ids) => run(`const boxes = ${text(ids)}.map(id => canvas.current.byId.get(id)), { width, height } = canvas.size
    const x = Math.min(...boxes.map(box => box.x)), y = Math.min(...boxes.map(box => box.y)), wide = Math.max(...boxes.map(box => box.x + box.width)) - x, high = Math.max(...boxes.map(box => box.y + box.height)) - y
    const scale = [1, 0.5, 0.25].find(size => wide * size < width - 160 && high * size < height - 160) ?? 0.25
    canvas.setCamera({ scale, x: Math.round((width - wide * scale) / 2 - x * scale), y: Math.round((height - high * scale) / 2 - y * scale) }); await frames(2)`)
  const inWindow = 'const main = document.querySelector("main").getBoundingClientRect(), scale = canvas.view.scale; const spot = (x, y) => ({ x: main.x + canvas.view.x + x * scale, y: main.y + canvas.view.y + y * scale });'
  const grab = { x: 24, y: 12 }
  const press = id => run(`${inWindow} const box = canvas.current.byId.get(${text(id)}); return spot(box.x + ${grab.x}, box.y + ${grab.y})`)
  const byMouse = {
    async select(ids) { await view(...ids); for (const [at, id] of ids.entries()) { click(await press(id), ...at ? ['shift'] : []); await until(`canvas.selection.length === ${at + 1} && canvas.selected === ${text(id)}`) } },
    async move({ ids, into, at }) {
      const inScene = await run(`return canvas.current.byId.has(${text(into)})`)
      if (ids.length > 1) { await byMouse.select(ids) }
      await view(ids[0], ...inScene ? [into] : [])
      const from = await press(ids[0])
      if (!inScene) { await drag(from, await run(`const box = document.querySelector('nav [data-container="${into}"]').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }`)); return }
      // Close to the lower left corner, where no step is. From there it finds its place.
      const [x, y] = at ?? [16, undefined]
      await drag(from, await run(`${inWindow} const box = canvas.current.byId.get(${text(into)}); return spot(box.x + ${x + grab.x}, Math.min(box.y + ${y === undefined ? 'box.height - 4' : y + grab.y}, box.y + box.height - 4))`))
    },
    async join({ from, to, port }) {
      await view(from, to)
      const [a, b] = await run(`${inWindow} const a = window.proof.outputsOf(canvas.current.byId.get(${text(from)})).find(item => item.port === ${text(port)} || !${text(port ?? '')}), b = canvas.current.byId.get(${text(to)}), end = window.proof.inputOf(b) ?? b; return [spot(a.x, a.y), spot(end.x + 12, end.y)]`)
      await drag(a, b)
    },
    async cut({ wire, at }) {
      await view(at)
      const spot = await run(`${inWindow} const { points } = canvas.current.wires.find(item => item.wire.id === ${text(wire)})
        for (let at = 1; at < points.length; at++) for (let part = 0.2; part < 1; part += 0.2) { const x = points[at - 1].x + (points[at].x - points[at - 1].x) * part, y = points[at - 1].y + (points[at].y - points[at - 1].y) * part, on = [canvas.view.x + x * scale, canvas.view.y + y * scale], hit = canvas.at(...on); if (hit?.item.node.kind !== 'step' && !hit?.header && !canvas.portAt(...on) && canvas.wireAt(...on)?.wire.id === ${text(wire)}) return spot(x, y) }`)
      click(spot)
      await until(`canvas.selectedWire === ${text(wire)}`)
      await byMouse.button('[data-edit=remove]')
    },
    async delete({ ids }) { await byMouse.select(ids); await byMouse.button('[data-edit=remove]') },
    async button(selector) { click(await run(`const box = document.querySelector(${text(selector)}).getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }`)) },
    async open({ id }) { await view(id); const at = await press(id); click(at); pointer('mouseDown', at); page.sendInputEvent({ type: 'mouseDown', x: Math.round(at.x), y: Math.round(at.y), button: 'left', clickCount: 2 }); page.sendInputEvent({ type: 'mouseUp', x: Math.round(at.x), y: Math.round(at.y), button: 'left', clickCount: 2 }) },
    async back() { await byMouse.button('nav button') },
    async answer(words) { await run(`[...document.querySelectorAll('.answers button')].find(button => button.textContent.startsWith(${text(words)})).id = 'chosen'`); await byMouse.button('#chosen') },
    undo: () => byMouse.button('[data-edit=undo]'), redo: () => byMouse.button('[data-edit=redo]')
  }

  // --- By keyboard ---

  const keyOf = { right: ['Right'], left: ['Left'], up: ['Up'], down: ['Down'], in: ['Down', command], out: ['Up', command], next: ['PageDown'], previous: ['PageUp'], 'wire right': ['Right', command], 'wire left': ['Left', command] }
  /** The shortest way over the keys from where the selection is, and then presses them. */
  const goTo = async (node, wire) => {
    const ways = await run(`const { walk } = window.proof, start = canvas.selected === undefined ? undefined : { node: canvas.selected, ...canvas.selectedWire && { wire: canvas.selectedWire } }, name = at => at ? at.node + '|' + (at.wire ?? '') : '', end = ${text(`${node}|${wire ?? ''}`)}
      const from = new Map([[name(start), undefined]]), open = [start]
      for (const at of open) { if (name(at) === end) break; for (const way of ${text(Object.keys(keyOf))}) { const next = walk(index, canvas.current, at, way); if (next && !from.has(name(next))) { from.set(name(next), [name(at), way]); open.push(next) } } }
      if (!from.has(end)) return undefined
      const list = []; for (let step = from.get(end); step; step = from.get(step[0])) list.unshift(step[1]); return list`)
    if (!ways) throw new Error(`No keys lead to ${node}`)
    for (const way of ways) key(...keyOf[way])
    if (!await until(`canvas.selected === ${text(node)} && canvas.selectedWire === ${wire ? text(wire) : 'undefined'}`)) throw new Error(`The keys ${ways} do not lead to ${node}`)
    pressed += ways.length; longest = Math.max(longest, ways.length)
  }
  let pressed = 0, longest = 0
  /** Opens a list, types until the row is there, and takes it. */
  const pickRow = async (id, letter) => {
    key(letter, command, 'shift')
    await until('document.querySelector(".pick input") || document.querySelector(".answers")')
    const words = await run(`return index.byId.get(${text(id)}).name`)
    return async () => {
      await until('document.activeElement.matches(".pick input")')
      for (const letter of words) page.sendInputEvent({ type: 'char', keyCode: letter })
      await until(`document.activeElement.value === ${text(words)}`)
      // Several may have this name. The place under it tells them apart.
      const steps = await run(`const place = index.path(${text(id)}).map(node => node.name).join(' > ') || index.graph.name, rows = [...document.querySelectorAll('.pick [role=option]')]; const want = rows.findIndex(row => row.firstChild.textContent === ${text(words)} && (row.lastChild.textContent === place || row.getAttribute('aria-disabled') === 'true')); return want < 0 ? -1 : (want - rows.findIndex(row => row.getAttribute('aria-selected') === 'true') + rows.length) % rows.length`)
      if (steps < 0) throw new Error(`${id} is not in the list`)
      for (let at = 0; at < steps; at++) key('Down')
      key('Return')
    }
  }
  const byKeyboard = {
    async select(ids) { await goTo(ids[0]); for (const id of ids.slice(1)) { const way = await run(`return ${text(['right', 'left', 'up', 'down', 'next', 'previous'])}.find(way => window.proof.walk(index, canvas.current, { node: canvas.selected }, way)?.node === ${text(id)})`); key(...keyOf[way], 'shift'); await until(`canvas.selected === ${text(id)} && canvas.selection.length > 1`) } },
    async move({ ids, into, at }) {
      await byKeyboard.select(ids)
      const how = await run(`const parent = index.byId.get(${text(ids[0])}).parent; return parent === ${text(into)} ? 'stay' : index.byId.get(parent).parent === ${text(into)} ? 'out' : 'list'`)
      if (how === 'out') key('Up', 'alt', 'shift'); else if (how === 'list') await (await pickRow(into, 'M'))(); else await stepTo({ ids, into, at })
    },
    async join({ from, to, port }) {
      await goTo(from)
      const next = await pickRow(to, 'L')
      if (await run('return !!document.querySelector(".answers")')) await byKeyboard.answer(port)
      await next()
    },
    async cut({ wire, at }) { await goTo(at, wire); key('Delete') },
    async delete({ ids }) { await byKeyboard.select(ids); key('Delete') },
    async open({ id }) { await goTo(id); key('Return') },
    async back() { key('Escape') },
    async answer(words) { const at = await run(`return [...document.querySelectorAll('.answers button')].findIndex(button => button.textContent.startsWith(${text(words)}))`); if (at < 0) throw new Error(`No answer ${words}`); for (let step = 0; step < at; step++) key('Right'); key('Return') },
    undo: async () => key('Z', command), redo: async () => key('Y', command)
  }

  const hands = mouse ? byMouse : byKeyboard, first = await run(`return ${sorted}`), states = [first], warned = { mouse: 0 }
  for (const [number, edit] of edits.entries()) {
    const label = `by ${by}: ${edit.name}`, was = await run('return { undos: editing.history.undos, root: canvas.shownRoot }')
    try {
      if (edit.refused) { await refuse(edit, label); continue }
      await hands[edit.do](edit)
      if (edit.do === 'open' || edit.do === 'back') { check(label, await until(`canvas.shownRoot === ${text(edit.id)}`), await run('return String(canvas.shownRoot)')); await shot(`${number}`); continue }
      if (edit.asks) {
        const asked = await until('document.querySelector(".answers button") === document.activeElement'), said = await run('return document.querySelector(".over")?.innerText ?? ""')
        const words = { wire: /The wire from|gets no more rows/, variable: /would no longer see the variable/, when: /(run|wait)s? /, refused: /never crosses the edge/ }
        if ([1, 10, 14].includes(number)) await shot(`${number}`)
        check(`${label}: asks first`, asked && Object.keys(words).every(kind => words[kind].test(said) === edit.asks.includes(kind)), `${said.replace(/\s+/g, ' ')} ${await run('return document.querySelector("#said").textContent')}`)
        await hands.answer(edit.answer)
      }
      const nothing = edit.answer === 'Leave it'
      const done = await until(`!editing.busy && !document.querySelector('.over') && editing.history.undos ${nothing ? '===' : '>'} ${was.undos}`)
      if (edit.do === 'move' && !nothing) await settleAt(edit)
      const good = await run(`const all = editing.history.index; return ${edit.do === 'move' ? `${text(edit.ids)}.every(id => { const at = all.path(id).map(node => node.id); return ${nothing ? '!' : ''}at.includes(${text(edit.into)}) })`
        : edit.do === 'delete' ? `${text(edit.ids)}.every(id => !all.byId.has(id))` : edit.do === 'cut' ? `!all.graph.wires.some(wire => wire.id === ${text(edit.wire)})`
          : edit.asks ? 'all.graph.wires.some(wire => wire.id === "locations>returns-to-supplier")' : `all.graph.wires.some(wire => wire.from === ${text(edit.from)} && wire.to === ${text(edit.to)})`}`)
      check(label, done && good, `${done ? '' : 'nothing changed; '}${await run('return document.querySelector("#said").textContent')}`)
    } catch (error) { check(label, false, error.message); if (await run('return !!document.querySelector(".over")')) { key('Escape'); await until('!editing.busy') } }
  }
  async function refuse(edit, label) {
    // The other end is a step that keeps its rows, in another Data Flow and already with an input.
    const to = 'merge-stock-counts-lines'
    if (mouse) {
      await view(edit.from, to)
      const [a, b] = await run(`${inWindow} const a = window.proof.outputsOf(canvas.current.byId.get(${text(edit.from)}))[1], b = canvas.current.byId.get(${text(to)}); return [spot(a.x, a.y), spot(b.x + 12, b.y + 22)]`)
      await drag(a, b)
    } else { await goTo(edit.from); const next = await pickRow(to, 'L'); await byKeyboard.answer(edit.port); await next(); await until('document.querySelector(".pick")') }
    const said = mouse ? (await until('!document.querySelector("#said").hidden'), await run('return document.querySelector("#said").textContent')) : await run('return document.querySelector(".pick [aria-selected=true]")?.innerText ?? [...document.querySelectorAll(".pick [role=option]")].map(row => row.innerText).join()')
    check(`by ${by}: a wire that makes no sense is refused with its reason`, /already gets its rows/.test(said), said)
    if (!mouse) { key('Escape'); await until('!editing.busy') }
  }
  /** Goes on to the exact place, as somebody would who wants it there: by a second drag, or with Alt and the arrows. */
  async function stepTo({ ids, into, at }) {
    const off = () => run(`const node = editing.history.index.byId.get(${text(ids[0])}); return [${at[0]} - node.x, ${at[1]} - node.y]`)
    let [x, y] = await off()
    if (mouse) { if (x || y) { await view(into); const from = await press(ids[0]), scale = await run('return canvas.view.scale'); await drag(from, { x: from.x + x * scale, y: from.y + y * scale }); await until('!editing.busy') } }
    else for (const [far, plus, minus] of [[x, 'Right', 'Left'], [y, 'Down', 'Up']]) for (let step = 0; step < Math.abs(far) / 16; step++) { const undos = await run('return editing.history.undos'); key(far > 0 ? plus : minus, 'alt'); await until(`editing.history.undos > ${undos}`); if ((await off()).every(value => !value)) break }
    return off()
  }
  async function settleAt(edit) {
    if (!edit.at) return
    const [x, y] = await stepTo(edit), { ids } = edit
    check(`by ${by}: "${ids[0]}" stands exactly where it should`, !x && !y, `${x}, ${y} away`)
  }

  const last = await run(`return ${sorted}`), changes = await run('return editing.history.undos'), used = await run('return window.used')
  check(`by ${by}: only the ${by} was used`, mouse ? used.key === 0 && used.pointer > 0 : used.pointer === 0 && used.key > 0, `${used.key} keys, ${used.pointer} events of the mouse`)
  if (!mouse) console.log(`By keyboard: ${used.key} keys for the whole list, ${pressed} of them to walk, ${longest} at most to one step`)

  // The canvas has only drawn anew what changed. Now everything has to be on the picture at its new place.
  const wrong = await run('const each = await window.proof.allStepsAreDrawn(); return { each: [...each.wrong, ...window.proof.wrongWires(), ...window.proof.wrongShapes()], seen: each.seen, steps: index.steps() }')
  check(`by ${by}: afterwards every step, wire and container is on the picture`, !wrong.each.length && wrong.seen === wrong.steps, `${wrong.seen} of ${wrong.steps} steps; ${wrong.each.slice(0, 4).join('; ')}`)
  await run('canvas.fit()'); await shot('end')

  for (let at = 0; at < changes; at++) { await hands.undo(); await until(`editing.history.undos === ${changes - at - 1}`) }
  check(`by ${by}: undoing all ${changes} changes gives back the first graph`, await run(`return ${sorted}`) === states[0] && await run('return editing.history.undos') === 0)
  const again = !mouse ? [] : await run('const each = await window.proof.allStepsAreDrawn(); return [...each.wrong, ...window.proof.wrongWires(), ...window.proof.wrongShapes()]')
  if (mouse) check('and the first picture', !again.length, again.slice(0, 4).join('; '))
  for (let at = 0; at < changes; at++) { await hands.redo(); await until(`editing.history.redos === ${changes - at - 1}`) }
  check(`by ${by}: redoing them gives the last one`, await run(`return ${sorted}`) === last)

  if (mouse) await dragging()
  else await walking()

  /** What only happens during a drag. */
  async function dragging() {
    const id = 'find-new-stock-counts'
    await view(id)
    const before = await run(`return ${sorted}`), from = await press(id), size = await run('return canvas.size')
    pointer('mouseMove', from); pointer('mouseDown', from)
    for (const part of [0.3, 0.7, 1]) pointer('mouseMove', { x: from.x + (size.width - 10 - from.x) * part, y: from.y }, 'leftButtonDown')
    const camera = await run('return canvas.view.x'), follows = await until(`canvas.view.x < ${camera} - 300`)
    const under = await run('const { carried, view } = canvas, box = canvas.current.byId.get("find-new-stock-counts"); return view.x + (box.x + carried.x) * view.scale')
    check('the view follows a step that is held at the edge, and the step stays under the pointer', follows && Math.abs(under + grab.x - (size.width - 10)) < 40, `${under}`)
    key('Escape')
    check('Esc puts a dragged step back', await until('!editing.busy') && before === await run(`return ${sorted}`) && await run('return canvas.carried.x === 0'))
    pointer('mouseUp', { x: size.width - 10, y: from.y })
    // A Data Flow takes no plain step. It says so while the step is held over it.
    await view('extract-stock-counts', id)
    const [a, b] = [await press(id), await press('extract-stock-counts')]
    pointer('mouseMove', a); pointer('mouseDown', a)
    for (const part of [0.5, 1]) pointer('mouseMove', { x: a.x + (b.x - a.x) * part, y: a.y + (b.y - a.y) * part }, 'leftButtonDown')
    check('a step over a Data Flow that cannot take it says why before it is dropped', await until('/holds only steps for rows/.test(document.querySelector("#said").textContent)'), await run('return document.querySelector("#said").textContent'))
    await shot('refused')
    pointer('mouseUp', b)
    check('and dropping it changes nothing', await until('!editing.busy') && before === await run(`return ${sorted}`))
  }
  /** Every step has to be within reach of the keys, also without the ones that go through a container in its order. */
  async function walking() {
    // The keys stay in what is open: a question goes round its answers, and a list has only its field.
    await run('canvas.select("clean-stock-counts")')
    key('L', command, 'shift'); await until('document.querySelector(".answers")')
    const words = 'document.activeElement.textContent', first = await run(`return ${words}`)
    key('Tab'); const second = await until(`${words} === 'rejected'`); key('Tab')
    const round = first === 'good' && second && await until(`${words} === 'good'`)
    key('Return'); await until('document.querySelector(".pick")'); key('Tab'); await run('await frames(5)')
    check('Tab does not leave a question or a list', round && await run('return document.activeElement.matches(".pick input")'))
    key('Escape')
    check('Esc closes the list, and the keys are back on the canvas', await until('!editing.busy && document.activeElement.matches("main")'))
    await run('canvas.selectAll([])')
    const reach = ways => run(`const { walk } = window.proof, seen = new Set(), open = [walk(index, canvas.current, undefined, 'right')]; seen.add(open[0].node)
      for (const at of open) for (const way of ${text(ways)}) { const next = walk(index, canvas.current, at, way); if (next && !next.wire && !seen.has(next.node)) { seen.add(next.node); open.push(next) } } return [seen.size, index.graph.nodes.length]`)
    const all = await reach(Object.keys(keyOf)), arrows = await reach(['right', 'left', 'up', 'down', 'in', 'out'])
    check('the keys reach every step and container', all[0] === all[1], `${all}; ${arrows[0]} with arrows alone`)
    console.log(`Within reach: ${all[0]} of ${all[1]}, with arrows alone ${arrows[0]}`)
  }
  return last
}
