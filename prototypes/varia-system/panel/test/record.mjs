// Only for finding the red Mac case: writes down what the caret does. It is taken out again.
import { makeProject, work } from '../project.mjs'
import { openPanel } from './keyboard.mjs'

const rounds = Number(process.argv[2]), chance = 0, folder = `${work}/record`
makeProject(folder, {})
const p = await openPanel(folder, 'labels', {}), { page } = p, { reach, press, type, apply } = p.hands
await reach('textbox', 'Template')
await page.evaluate(chance => {
  const log = window.__log = []; window.__jumps = []
  const ec = () => document.activeElement?.editContext, state = () => `dom ${getSelection().anchorOffset} ec ${ec()?.selectionStart} "${document.activeElement?.textContent}"`
  const say = what => log.push(`${performance.now().toFixed(1)} ${what} | ${state()}`)
  const stall = () => { if (Math.random() < chance) { const end = performance.now() + 105 + Math.random() * 60; while (performance.now() < end); log.push('  stalled') } }
  const raf = window.requestAnimationFrame.bind(window); window.requestAnimationFrame = f => raf(t => { f(t); stall() })
  window.addEventListener('selectionchange', () => say('selectionchange'), true)
  const move = EditContext.prototype.updateSelection; EditContext.prototype.updateSelection = function (a, b) { const was = this.selectionStart; move.call(this, a, b); const by = window.event?.type ?? 'nothing'; log.push(`${performance.now().toFixed(1)}   caret ${was} -> ${a}-${b} during ${by}`); if (by === 'selectionchange') window.__jumps.push(`${was} -> ${a}`) }
  for (const name of ['focusin', 'focusout', 'keyup', 'click']) window.addEventListener(name, () => say(name), true)
  window.addEventListener('keydown', e => say('key ' + e.key), true)
  const set = Selection.prototype.setBaseAndExtent; Selection.prototype.setBaseAndExtent = function (...a) { set.apply(this, a); say('setBase') }
}, chance)
let bad = 0, jumps = 0
for (let i = 0; i < rounds; i++) {
  await press('ControlOrMeta+a', 'Delete'); await type('(abc)'); await press('Tab', 'Shift+Tab', 'ArrowRight'); await type(' bad'); await press('ControlOrMeta+z'); await type(' good'); await apply()
  await press('Tab', 'Shift+Tab', 'ArrowRight', ...Array(6).fill('ArrowLeft')); await type(')'); await press('ControlOrMeta+z'); await type('d'); await apply()
  await new Promise(d => setTimeout(d, 250))
  const { text, jumped, log } = await page.evaluate(() => ({ text: document.activeElement.textContent, jumped: window.__jumps.splice(0), log: window.__log.splice(0) }))
  jumps += jumped.length
  if (i === 0) console.log(text, jumped, '\n' + log.join('\n'))
  if (text !== '(abcd) good') { bad++; if (bad < 4) console.log(i, text, jumped, '\n' + log.join('\n')); else console.log(i, text, jumped) } else if (jumped.length && jumps < 4) console.log(i, 'right text', jumped, '\n' + log.join('\n'))
}
console.log(`rounds ${rounds}, wrong ${bad}, jumps ${jumps}`)
await p.close()
if (bad) process.exitCode = 1
