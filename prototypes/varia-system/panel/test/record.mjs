// Only for finding the red Mac case: writes down what the caret does without the repair, in a new window each time. It is
// taken out again.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build, here, makeProject, work } from '../project.mjs'
import { openPanel } from './keyboard.mjs'

const rounds = Number(process.argv[2]), folder = `${work}/record`, box = join(here, 'app/page/panel/CodeBox.tsx'), repaired = readFileSync(box, 'utf8')
const before = repaired.replace(/^.*window\.addEventListener\('selectionchange', report, true\)\n/m, '')
if (before === repaired) throw new Error('The repair was not found.')
writeFileSync(box, before.replace(/^ *const report = .*\n/m, '').replace("window.removeEventListener('selectionchange', report, true); ", ''))
await build()
let bad = 0, moved = 0
for (let i = 0; i < rounds; i++) {
  makeProject(folder, {})
  const p = await openPanel(folder, 'labels', {}), { page } = p, { reach, press, type, apply } = p.hands
  await reach('textbox', 'Template')
  await page.evaluate(() => {
    const log = window.__log = [], say = what => log.push([performance.now(), what, getSelection().anchorOffset, document.activeElement?.editContext?.selectionStart])
    window.__jumps = 0
    const move = EditContext.prototype.updateSelection
    EditContext.prototype.updateSelection = function (a, b) { const was = this.selectionStart; move.call(this, a, b); if (window.event?.type === 'selectionchange') { window.__jumps++; say(`JUMP of the caret from ${was} to ${a}`) } }
    window.addEventListener('selectionchange', () => say('report'), true)
    window.addEventListener('keydown', event => say(`key ${event.key}`), true)
    const set = Selection.prototype.setBaseAndExtent
    Selection.prototype.setBaseAndExtent = function (...where) { set.apply(this, where); say('drawn') }
  })
  await press('ControlOrMeta+a'); await type('(abc)'); await press('Tab', 'Shift+Tab', 'ArrowRight'); await type(' bad'); await press('ControlOrMeta+z'); await type(' good'); await apply()
  await press('Tab', 'Shift+Tab', 'ArrowRight', ...Array(6).fill('ArrowLeft')); await type(')'); await press('ControlOrMeta+z'); await type('d'); await apply()
  const { text, jumps, log } = await page.evaluate(async () => { await new Promise(done => setTimeout(done, 300)); return { text: document.activeElement.textContent, jumps: window.__jumps, log: window.__log } })
  await p.close()
  if (text !== '(abcd) good') bad++
  if (jumps) moved++
  console.log(`round ${i}: ${text}, ${jumps} jumps`)
  if (jumps && moved <= 3) console.log(log.map(([time, what, drawn, caret]) => `  ${time.toFixed(1)} ${what} (drawn at ${drawn}, caret at ${caret})`).join('\n'))
}
writeFileSync(box, repaired)
console.log(`Without the repair: wrong text in ${bad} of ${rounds} windows, a jump in ${moved}.`)
