// The checks of the picture and of mouse and keys, with real input events of Electron.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BrowserWindow } from 'electron'

export async function checkPage({ open }) {
  const cases = [], check = (name, passed, detail) => { cases.push({ name, passed: Boolean(passed), ...detail && { detail: String(detail).slice(0, 600) } }) }
  const window = await open({ steps: 500 }), page = window.webContents
  const run = code => page.executeJavaScript(`(async () => { const { canvas, index } = window.proof; const frames = async count => { while (count--) await new Promise(requestAnimationFrame) }; ${code} })()`)
  const shot = async name => { await run('await frames(40)'); writeFileSync(join(process.env.VARIA_PROOF_OUT, `${name}.png`), (await page.capturePage()).toPNG()) }
  window.focus(); page.focus()

  const all = await run('canvas.fit(); await frames(3); return { drawn: canvas.drawn(), wires: index.graph.wires.length, containers: index.graph.nodes.filter(node => node.kind === "container").length }')
  check('Fit shows all 500 steps, every container and every wire at once', all.drawn.steps.length === 500 && new Set(all.drawn.steps).size === 500 && all.drawn.wires.length === all.wires && all.drawn.containers.length === all.containers, `${all.drawn.steps.length} steps, ${all.drawn.containers.length} of ${all.containers} containers, ${all.drawn.wires.length} of ${all.wires} wires at ${Math.round(all.drawn.scale * 100)} %`)
  await shot('whole-graph')

  const each = await run('return window.proof.allStepsAreDrawn()')
  check('every step can be reached by pan and zoom, and its card, colour and name are there', each.seen === 500 && !each.wrong.length, `${each.seen} seen; ${each.wrong.slice(0, 5).join('; ')}`)

  const lines = await run('return { wrong: window.proof.wrongWires(), all: canvas.current.wires.length }')
  check('every wire is on the picture, with its colour at both ends and its arrow', lines.all === all.wires && !lines.wrong.length, `${lines.all} wires; ${lines.wrong.length} wrong: ${lines.wrong.slice(0, 5).join('; ')}`)

  const shapes = await run('return window.proof.wrongShapes()')
  check('the block and the sign of every step and the edges of every container are on the picture', !shapes.length, `${shapes.length} wrong: ${shapes.slice(0, 5).join('; ')}`)

  // Far away the names of steps are gone, and steps stay visible as blocks.
  const details = await run(`const at = async scale => { canvas.setCamera({ scale, x: 0, y: 0 }); await frames(30); return { ...canvas.drawn(), texts: canvas.labels().length } }
    return { near: await at(1), middle: await at(0.3), far: await at(0.12) }`)
  check('detail is left away when far out', details.near.detail === 'near' && details.near.texts > 0 && details.middle.detail === 'middle' && !details.middle.texts && details.far.detail === 'far' && !details.far.texts && details.far.steps.length > details.near.steps.length)

  await run('canvas.setCamera({ scale: 0.3, x: 0, y: 0 })')
  await shot('middle-distance')

  // Every Data Flow, not a chosen one.
  const both = await run(`const result = []; for (const node of index.graph.nodes) if (node.type === 'data-flow') result.push({ id: node.id, ...await window.proof.sameInBoth(node.id) }); return result`)
  const different = both.filter(flow => flow.differences.length)
  check('every Data Flow has the same steps, wires, places and pictures in place and full size', both.length >= 40 && !different.length, different.length ? `${different.length} differ: ${different[0].id}: ${different[0].differences[0]}` : `${both.length} Data Flows, ${both.reduce((sum, flow) => sum + flow.steps.length, 0)} steps`)

  // The same way in and out for a person: double-click on the header, Esc, Enter, Esc.
  const flow = both.find(item => item.id.startsWith('price-and-load')).id
  const target = await run(`const flow = ${JSON.stringify(flow)}, box = canvas.current.byId.get(flow); canvas.setCamera({ scale: 0.8, x: 200 - box.x * 0.8, y: 200 - box.y * 0.8 }); await frames(3)
    const at = canvas.screen(flow), main = document.querySelector('main').getBoundingClientRect(); return { x: Math.round(main.x + at.x + 150), y: Math.round(main.y + at.y + 10), camera: canvas.view }`)
  await shot('in-place')
  const press = (count, { x, y } = target) => { for (const type of ['mouseDown', 'mouseUp']) page.sendInputEvent({ type, x, y, button: 'left', clickCount: count }) }
  const key = keyCode => { page.sendInputEvent({ type: 'keyDown', keyCode }); page.sendInputEvent({ type: 'keyUp', keyCode }) }
  // Input events arrive in their own time, so this waits for what they do and not for a number of frames.
  const until = code => run(`for (let at = 0; at < 600; at++) { if (${code}) { await frames(3); return true } await frames(1) } return false`)
  const path = () => run('return document.querySelector("nav").innerText.replace(/\\s*\\n\\s*/g, " > ")')
  press(1); press(2)
  check('a double-click on the header of a Data Flow opens it full size', await until(`canvas.shownRoot === ${JSON.stringify(flow)}`))
  const names = await run(`return [index.graph.name, ...index.path(${JSON.stringify(flow)}).map(node => node.name), index.byId.get(${JSON.stringify(flow)}).name]`)
  const shown = await run('return [...document.querySelector("nav").children].map(part => part.textContent)')
  check('the toolbar then shows its path', JSON.stringify(names) === JSON.stringify(shown), shown.join(' > '))
  await shot('full-size')
  key('Escape')
  const back = await until('canvas.shownRoot === undefined')
  const camera = await run('return canvas.view')
  check('Esc goes back to the same place on the graph', back && JSON.stringify(camera) === JSON.stringify(target.camera), JSON.stringify(camera))
  check('Enter on the selected Data Flow opens it too', await until(`canvas.selected === ${JSON.stringify(flow)}`) && (key('Return'), await until(`canvas.shownRoot === ${JSON.stringify(flow)}`)), await path())
  key('Escape')
  await until('canvas.shownRoot === undefined')

  const wheel = extra => page.sendInputEvent({ type: 'mouseWheel', x: 700, y: 400, deltaX: 0, deltaY: -120, canScroll: true, ...extra })
  await run('canvas.setCamera({ scale: 0.5, x: 0, y: 0 })')
  wheel({})
  check('the wheel pans', await until('canvas.view.y !== 0 && canvas.view.scale === 0.5'), JSON.stringify(await run('return canvas.view')))
  const point = 'const box = document.querySelector("main").getBoundingClientRect(), view = canvas.view; const at = [(700 - box.x - view.x) / view.scale, (400 - box.y - view.y) / view.scale];'
  await run('canvas.setCamera({ scale: 0.5, x: 0, y: 0 })')
  const under = await run(`${point} return at`)
  wheel({ modifiers: ['control'] })
  const zoomed = await until('canvas.view.scale !== 0.5'), still = await run(`await frames(30); ${point} return at`)
  check('Ctrl and the wheel zoom towards the pointer', zoomed && Math.hypot(still[0] - under[0], still[1] - under[1]) < 0.01, `${under} and ${still}`)
  await run('canvas.setCamera({ scale: 0.5, x: 0, y: 0 })')
  page.sendInputEvent({ type: 'mouseDown', x: 700, y: 400, button: 'left', clickCount: 1 })
  page.sendInputEvent({ type: 'mouseMove', x: 760, y: 430, button: 'left', modifiers: ['leftButtonDown'] })
  page.sendInputEvent({ type: 'mouseUp', x: 760, y: 430, button: 'left', clickCount: 1 })
  check('dragging pans', await until('canvas.view.x === 60 && canvas.view.y === 30'), JSON.stringify(await run('return canvas.view')))
  // Another window in front must not stop the frames that every check here waits for.
  const cover = new BrowserWindow({ ...window.getBounds(), alwaysOnTop: true, focusable: false })
  const frames = await Promise.race([run('await window.proof.frames(150); return document.visibilityState'), new Promise(done => setTimeout(done, 20_000, 'no frames'))])
  cover.destroy()
  check('a window that is covered still gets its frames', frames === 'visible', frames)
  window.focus(); page.focus()

  key('0')
  check('0 fits the whole graph', await until('canvas.drawn().steps.length === 500'))
  window.destroy()
  return cases
}
