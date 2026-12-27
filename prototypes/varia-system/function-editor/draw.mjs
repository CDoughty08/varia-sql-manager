// Draws price-line from an empty canvas, with real input events of Electron: once by mouse and once by keyboard. Both have to
// give the C# that is in the folder. By mouse the words are still typed, but no key does anything else.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { priceLine } from './price-line.mjs'

const expected = readFileSync(new URL('./price-line/PriceLine.cs', import.meta.url), 'utf8'), text = JSON.stringify
const command = process.platform === 'darwin' ? 'meta' : 'control'

export async function drawBoth(open) {
  const cases = [], check = (name, passed, detail) => { cases.push({ name, passed: Boolean(passed), ...!passed && detail && { detail: String(detail).slice(0, 700) } }) }, ends = {}
  for (const by of ['mouse', 'keyboard']) {
    const window = await open()
    try { ends[by] = await draw(by, window, check) } catch (error) {
      check(`by ${by}: the whole list`, false, error.message)
      writeFileSync(join(process.env.VARIA_PROOF_OUT, `stopped-${by}.png`), (await window.webContents.capturePage()).toPNG())
    }
    window.destroy()
  }
  check('both drawings give the same C#, byte for byte', ends.mouse && ends.mouse.code === ends.keyboard?.code)
  // Only where the nodes stand may differ, because the keyboard moves them in steps of 16 points.
  check('both have the same nodes, fields and wires', ends.mouse && ends.mouse.graph === ends.keyboard?.graph, `${ends.mouse?.graph} / ${ends.keyboard?.graph}`)
  return cases
}

async function draw(by, window, check) {
  const mouse = by === 'mouse', page = window.webContents, out = name => join(process.env.VARIA_PROOF_OUT, name)
  const run = code => page.executeJavaScript(`(async () => { const { canvas, editing, now, index } = window.proof; const frames = async count => { while (count--) await new Promise(requestAnimationFrame) }; ${code} })()`)
  /** Waits for what an event does, and not for a number of frames. */
  const until = async (code, what = code) => { if (!await run(`for (let at = 0; at < 600; at++) { if (${code}) return true; await frames(1) } return false`)) throw new Error(`This did not happen: ${what}. ${await run('return document.querySelector("#said").textContent')}`) }
  const plain = `(({ nodes, wires, values, signature, name }) => JSON.stringify({ name, signature, nodes: nodes.map(({ x, y, width, height, ...rest }) => Object.fromEntries(Object.entries(rest).sort())).sort((a, b) => a.id < b.id ? -1 : 1), wires: wires.toSorted((a, b) => a.id < b.id ? -1 : 1), values: values.toSorted((a, b) => a.id < b.id ? -1 : 1) }))(editing.history.graph)`

  await run(`window.used = { keys: 0, pointer: 0 }; addEventListener('keydown', () => { window.used.keys++ }, true)
    // The real mouse of the computer may lie over the window and send a move, but it presses nothing.
    for (const type of ['pointerdown', 'wheel']) addEventListener(type, () => { window.used.pointer++ }, true)`)
  let pressed = 0
  // A button is pressed by the character of Enter, which a real key sends too.
  const key = (keyCode, ...modifiers) => { pressed++; page.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); if (keyCode === 'Return') page.sendInputEvent({ type: 'char', keyCode }); page.sendInputEvent({ type: 'keyUp', keyCode, modifiers }) }
  const type = async words => { for (const letter of words) page.sendInputEvent({ type: 'char', keyCode: letter }); await until(`document.activeElement.value === ${text(words)}`, `typing ${words}`) }
  const pointer = (kind, { x, y }, clickCount = 1, ...modifiers) => page.sendInputEvent({ type: kind, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: kind === 'mouseMove' ? 0 : clickCount, modifiers })
  const click = (at, times = 1) => { pointer('mouseMove', at); for (let count = 1; count <= times; count++) { pointer('mouseDown', at, count); pointer('mouseUp', at, count) } }
  const drag = async (from, to) => {
    pointer('mouseMove', from); pointer('mouseDown', from)
    // First away from there, because less than 4 points would count as a click. The browser joins the moves of one frame.
    pointer('mouseMove', { x: from.x + 6, y: from.y + 6 }, 0, 'leftButtonDown'); await run('await frames(2)')
    for (const part of [0.2, 0.6, 1]) { pointer('mouseMove', { x: from.x + (to.x - from.x) * part, y: from.y + (to.y - from.y) * part }, 0, 'leftButtonDown'); await run('await frames(1)') }
    pointer('mouseUp', to)
  }
  const middle = selector => run(`const element = document.querySelector(${text(selector)}); element.scrollIntoView({ block: 'nearest' }); await frames(1); const box = element.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }`)
  const undos = () => run('return editing.history.undos')
  /** Where a row of the open list is, where the choice is now, and why the row cannot be chosen. */
  const rowOf = name => run(`const rows = [...document.querySelectorAll('.pick [role=option]')], at = rows.findIndex(row => row.firstChild.textContent === ${text(name)}); return { at, now: rows.findIndex(row => row.getAttribute('aria-selected') === 'true'), no: rows[at]?.getAttribute('aria-disabled') === 'true' && rows[at].lastChild.textContent }`)
  const name = id => run(`return index.byId.get(${text(id)}).name`)
  const additions = await run('return Object.fromEntries(window.proof.additions.map(item => [item.id, item.name]))')

  // --- By mouse ---

  /** Brings a part of the Function into the view, as somebody would by zoom and pan. */
  const view = area => run(`const { width, height } = canvas.size, area = ${text(area)}, scale = [1, 0.75, 0.5].find(size => area.width * size < width - 120 && area.height * size < height - 120) ?? 0.5
    canvas.setCamera({ scale, x: Math.round((width - area.width * scale) / 2 - area.x * scale), y: Math.round((height - area.height * scale) / 2 - area.y * scale) }); await frames(2)`)
  const boxes = ids => run(`const boxes = ${text(ids)}.map(id => canvas.current.byId.get(id)), x = Math.min(...boxes.map(box => box.x)), y = Math.min(...boxes.map(box => box.y)); return { x, y, width: Math.max(...boxes.map(box => box.x + box.width)) - x, height: Math.max(...boxes.map(box => box.y + box.height)) - y }`)
  const spot = ({ x, y }) => run(`const main = document.querySelector('main').getBoundingClientRect(), { view } = canvas; return { x: main.x + view.x + ${x} * view.scale, y: main.y + view.y + ${y} * view.scale }`)
  const corner = id => id === undefined ? { x: 0, y: 0 } : run(`const { x, y } = canvas.current.byId.get(${text(id)}); return { x, y }`)
  const field = data => `#fields [data-key="${data}"]`
  const put = async (data, value) => { if (await run(`return !!document.querySelector(${text(`#fields [data-key="${data}=${value}"]`)})`)) { click(await middle(field(`${data}=${value}`))); await until(`document.querySelector(${text(field(`${data}=${value}`))}).checked`); return } click(await middle(field(data)), 3); await until(`document.activeElement.dataset.key === ${text(data)}`); await type(value) }
  const select = async id => { await view(await boxes([id])); const at = await corner(id); click(await spot({ x: at.x + 60, y: at.y + 14 })); await until(`canvas.selected === ${text(id)} && canvas.selection.length === 1`) }
  const byMouse = {
    async signature({ name, takes, gives, results }) {
      await put('name', name)
      for (const [side, list] of [['takes', takes], ['gives', gives]]) for (const [at, [column, kind]] of list.entries()) { click(await middle(field(side))); await until(`document.querySelector(${text(field(`${side}-${at}-name`))})`); await put(`${side}-${at}-name`, column); await put(`${side}-${at}-type`, kind) }
      for (const [at, result] of results.entries()) { click(await middle(field('result'))); await until(`document.querySelector(${text(field(`result-${at}`))})`); await put(`result-${at}`, result) }
      // Leaving the last field takes it over.
      click(await spot({ x: 0, y: 0 }))
    },
    /** A double-click on a free place opens the list. What does not stand right then is dragged there. */
    async add({ what, makes, into, at }) {
      const from = await corner(into), wanted = { x: from.x + at[0], y: from.y + at[1] }
      await view({ ...wanted, width: 300, height: 200 })
      const place = into === undefined ? wanted : await run(`const box = canvas.current.byId.get(${text(into)}); return { x: Math.min(${wanted.x}, box.x + box.width - 12), y: Math.min(${wanted.y}, box.y + box.height - 12) }`)
      click(await spot(place), 2)
      await until('document.querySelector(".pick")')
      const { at: row } = await rowOf(additions[what])
      click(await middle(`#over-${row}`))
      await until(`editing.history.index.byId.has(${text(makes)}) && !editing.busy`)
      const now = await corner(makes)
      if (now.x === wanted.x && now.y === wanted.y) return
      const grab = await spot({ x: now.x + 60, y: now.y + 14 }), { scale } = await run('return canvas.view')
      await drag(grab, { x: grab.x + (wanted.x - now.x) * scale, y: grab.y + (wanted.y - now.y) * scale })
      await until(`!editing.busy && canvas.current.byId.get(${text(makes)}).x === ${wanted.x} && canvas.current.byId.get(${text(makes)}).y === ${wanted.y}`, `${makes} at its place`)
    },
    async fill({ node, fields }) { await select(node); for (const [data, value] of Object.entries(fields)) await put(data, value); await view(await boxes([node])); const at = await corner(node); click(await spot({ x: at.x + 60, y: at.y + 14 })) },
    async wire({ from, to, port, input }) {
      await view(await boxes([from, to]))
      const [a, b] = await run(`const { pins } = window.proof; return [pins(${text(from)}).find(pin => pin.side === 'out' && pin.value?.name === ${text(port)}), pins(${text(to)}).find(pin => pin.side === 'in' && pin.value?.name === ${text(input)})]`)
      await drag(await spot(a), await spot(b))
    },
    async cut(wire) {
      const at = await run(`const { points } = canvas.current.wires.find(item => item.wire.id === ${text(wire)}); return points.slice(1).map((point, at) => [points[at], point]).reduce((a, b) => Math.hypot(b[1].x - b[0].x, b[1].y - b[0].y) > Math.hypot(a[1].x - a[0].x, a[1].y - a[0].y) ? b : a).reduce((a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }))`)
      await view({ ...at, width: 1, height: 1 })
      click(await spot(at)); await until(`canvas.selectedWire === ${text(wire)}`)
      click(await middle('[data-edit=remove]'))
    },
    async undo() { click(await middle('[data-edit=undo]')) }, async redo() { click(await middle('[data-edit=redo]')) }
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
    await until(`canvas.selected === ${text(node)} && canvas.selectedWire === ${wire ? text(wire) : 'undefined'}`, `the keys ${ways} lead to ${node}`)
  }
  /** Types until the row is there, goes to it and takes it. */
  const pickRow = async words => {
    await until('document.activeElement.matches(".pick input")')
    await type(words)
    const { at, now, no } = await rowOf(words)
    if (at < 0 || no) throw new Error(`${words} cannot be chosen: ${no || 'it is not in the list'}`)
    const count = await run('return document.querySelectorAll(".pick [role=option]").length')
    for (let step = 0; step < (at - now + count) % count; step++) key('Down')
    key('Return')
  }
  const tabTo = async data => { for (let step = 0; step < 60; step++) { if (await run(`return document.activeElement.dataset.key === ${text(data)}`)) return; const was = await run('return document.activeElement.dataset.key'); key('Tab'); await until(`document.activeElement.dataset.key !== ${text(was)}`, `Tab goes on from ${was}`) } throw new Error(`Tab does not reach ${data}`) }
  const inField = async (data, value) => {
    if (await run(`return !!document.querySelector(${text(`#fields input[type=radio][name="${data}"]`)})`)) {
      // Tab goes to the chosen one, or to the first. The arrows choose.
      const values = await run(`return [...document.querySelectorAll(${text(`#fields input[name="${data}"]`)})].map(input => [input.value, input.checked])`), start = Math.max(0, values.findIndex(item => item[1]))
      await tabTo(`${data}=${values[start][0]}`)
      if (!values[start][1]) { key('Space'); await until('document.activeElement.checked') }
      for (let step = start; values[step % values.length][0] !== value; step++) { key('Right'); await until(`document.activeElement.value === ${text(values[(step + 1) % values.length][0])}`) }
      return
    }
    await tabTo(data)
    await type(value)
  }
  const byKeyboard = {
    async signature({ name, takes, gives, results }) {
      key('F2'); await until('document.activeElement.dataset.key === "name"')
      await type(name)
      for (const [side, list] of [['takes', takes], ['gives', gives]]) for (const [at, [column, kind]] of list.entries()) { await tabTo(side); key('Return'); await until(`document.activeElement.dataset.key === ${text(`${side}-${at}-name`)}`); await type(column); await inField(`${side}-${at}-type`, kind) }
      for (const [at, result] of results.entries()) { await tabTo('result'); key('Return'); await until(`document.activeElement.dataset.key === ${text(`result-${at}`)}`); await type(result) }
      key('Return'); await until('document.activeElement.matches("main")')
    },
    /** Behind the selected node, or into the container. Alt and the arrows then move it close to its place, first down and
        then sideways, because beside a loop one key takes a node over all of it. */
    async add({ what, makes, into, behind, at }) {
      const beside = behind ?? (into === undefined ? await run('return canvas.selected') : undefined)
      if (beside !== undefined) await goTo(beside); else if (into !== undefined) await goTo(into)
      key(beside === undefined && into !== undefined ? 'I' : 'A', command, 'shift')
      await pickRow(additions[what])
      await until(`canvas.selected === ${text(makes)} && !editing.busy`)
      for (const [axis, plus, minus] of [['y', 'Down', 'Up'], ['x', 'Right', 'Left']]) for (let step = 0; ; step++) {
        const off = await run(`return editing.history.index.byId.get(${text(makes)}).${axis}`) - at[axis === 'x' ? 0 : 1]
        if (Math.abs(off) <= 8) break
        if (step === 80) throw new Error(`${makes} does not get to its place`)
        key(off < 0 ? plus : minus, 'alt')
        await until(`editing.history.index.byId.get(${text(makes)}).${axis} - ${at[axis === 'x' ? 0 : 1]} !== ${off}`, `${makes} moves`)
      }
    },
    async fill({ node, fields }) { await goTo(node); key('F2'); await until('document.querySelector("#fields").contains(document.activeElement)'); for (const [data, value] of Object.entries(fields)) await inField(data, value); key('Return'); await until('document.activeElement.matches("main")') },
    async wire({ from, to, port, input }) {
      await goTo(from)
      key('L', command, 'shift')
      await until('document.querySelector(".pick")')
      const outputs = await run('return [...document.querySelectorAll(".pick [role=option]")].map(row => row.id)'), several = await run(`return window.proof.pins(${text(from)}).filter(pin => pin.side === 'out').length`)
      // A node with several outputs asks first which one.
      if (several > 1 && outputs.length) { await pickRow(port === undefined ? 'Then' : port); await until('document.activeElement.value === "" && document.activeElement.matches(".pick input")') }
      await pickRow(port === undefined ? await name(to) : `${await name(to)}: ${input}`)
    },
    async cut(wire) { await goTo(wire.split(/[.>]/)[0], wire); key('Delete') },
    async undo() { key('Z', command) }, async redo() { key('Y', command) }
  }

  // --- The list ---

  const hands = mouse ? byMouse : byKeyboard, wires = () => run('return editing.history.graph.wires.length + editing.history.graph.values.length')
  check(`by ${by}: the canvas is empty at first`, await run('const { nodes, wires, values, signature } = editing.history.graph; return ![nodes, wires, values, signature.takes, signature.gives, signature.results].some(list => list.length)'))
  for (const item of priceLine) {
    if (item.do === 'next' || item.do === 'value') {
      const before = await wires()
      await hands.wire(item)
      await until(`editing.history.graph.wires.length + editing.history.graph.values.length === ${before + 1} && !editing.busy`, `the wire from ${item.from} to ${item.to}`)
    } else await hands[item.do](item)
    if (item.do === 'fill') await until(`${text(Object.entries(item.fields))}.every(([field, value]) => editing.history.index.byId.get(${text(item.node)}).fields[field] === value)`, `the fields of ${item.node}`)
  }
  const code = await run('return now().code'), problems = await run('return now().problems'), graph = await run(`return ${plain}`), changes = await undos()
  if (code) writeFileSync(out(`drawn-by-${by}.cs`), code)
  check(`by ${by}: price-line is drawn, and its C# is the one in the folder`, code === expected, code ?? text(problems))
  const used = await run('return window.used')
  check(`by ${by}: only the ${by} was used`, mouse ? used.keys === 0 && used.pointer > 0 : used.pointer === 0 && used.keys > 0, text(used))
  console.log(`By ${by}: ${changes} changes with ${mouse ? `${used.pointer} presses of the button` : `${pressed} keys`}`)

  // --- The picture ---
  const missing = await run('return window.proof.wrongPicture()')
  check(`by ${by}: every node and every wire is on the picture, in its colour`, !missing.length, missing.join('; '))
  const shot = async (name, whole) => { await run('canvas.fit(); await frames(40)'); const area = await run('const box = document.querySelector("main").getBoundingClientRect(); return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) }'); writeFileSync(out(`${name}.png`), (await page.capturePage(whole ? undefined : area)).toPNG()) }
  await shot(`editor-by-${by}`, true)
  window.setContentSize(2180, 540); await run('canvas.selectAll([]); await frames(30)')
  await shot(`drawing-by-${by}`, false)
  window.setContentSize(1440, 900); await run('await frames(30)')

  // --- A wire goes, and the problem is at its node ---
  const wire = 'taxrules-net.value=>send-row.NetAmount'
  await hands.cut(wire)
  await until(`!editing.history.graph.values.some(item => item.id === ${text(wire)})`)
  const without = await run('return { ids: now().problems.map(problem => problem.node), code: now().code, shown: document.querySelector("#problems").innerText }')
  check(`by ${by}: without the wire to NetAmount, Send row says that it needs a value, and there is no C#`, without.ids.includes('send-row') && without.code === undefined && /Send row: "NetAmount" needs a value/.test(without.shown), text(without))
  if (mouse) await shot('without-a-wire', true)
  await hands.undo(); await until(`editing.history.undos === ${changes}`)
  if (mouse) {
    click(await run(`const line = [...document.querySelectorAll('#code span')].find(line => line.textContent.includes('running = running')); line.scrollIntoView({ block: 'nearest' }); await frames(1); const box = line.getBoundingClientRect(); return { x: box.x + 160, y: box.y + box.height / 2 }`))
    await until('canvas.selected === "set"')
    check('a click on a line of the C# goes to its node', true)
  } else {
    await run('canvas.selectAll([])')
    const reach = await run(`const { walk } = window.proof, nodes = new Set(), wires = new Set(), seen = new Set(), open = [walk(index, canvas.current, undefined, 'right')]
      for (const at of open) for (const way of ${text(Object.keys(keyOf))}) { nodes.add(at.node); if (at.wire) wires.add(at.wire); const next = walk(index, canvas.current, at, way), name = next && next.node + '|' + (next.wire ?? ''); if (next && !seen.has(name)) { seen.add(name); open.push(next) } } return [nodes.size, index.graph.nodes.length, wires.size, index.graph.wires.length + index.graph.values.length]`)
    check('the keys reach every node and every wire', reach[0] === reach[1] && reach[2] === reach[3], reach.join())
  }

  // --- Undo and redo ---
  for (let at = changes - 1; at >= 0; at--) { await hands.undo(); await until(`editing.history.undos === ${at}`) }
  check(`by ${by}: undoing all ${changes} changes leaves an empty Function`, await run('return !editing.history.graph.nodes.length && !editing.history.graph.signature.takes.length'))
  for (let at = 1; at <= changes; at++) { await hands.redo(); await until(`editing.history.undos === ${at}`) }
  check(`by ${by}: redoing them gives the same C#`, await run('return now().code') === code)
  return { code, graph }
}
