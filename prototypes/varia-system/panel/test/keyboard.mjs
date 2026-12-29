// Opens the panel for a test, and uses it only as somebody without a mouse would: every control is found by its role and
// name, and reached with Tab.
import { _electron } from '@playwright/test'
import { launch } from '../project.mjs'

export async function openPanel(folder, step, connections, more) {
  const app = await _electron.launch({ ...launch(folder, step, connections, more), chromiumSandbox: process.getuid?.() !== 0 })
  const page = await app.firstWindow(), problems = []
  page.on('pageerror', error => problems.push(error.message))
  page.on('console', message => { if (message.type() === 'error') problems.push(message.text()) })
  await page.getByRole('main').waitFor()
  const ended = new Promise(done => app.once('close', done))
  return { app, page, problems, starts: () => app.evaluate(() => globalThis.extension.starts), running: () => app.evaluate(() => globalThis.extension.running), hands: hands(page), ended,
    // For a click or a key that closes the window. The window can be gone before the click is reported as done, which is no fault.
    endedBy: async action => {
      await action.catch(error => { if (!/has been closed/.test(error.message)) throw error })
      let late
      await Promise.race([ended, new Promise((_, fail) => { late = setTimeout(() => fail(new Error('The window did not close within 30 seconds.')), 30_000) })]).finally(() => clearTimeout(late))
    },
    // Without the question about what is not applied.
    close: async () => { if (!page.isClosed()) await page.evaluate(() => window.panel.close()).catch(() => {}); await ended } }
}

export function hands(page) {
  const press = (...keys) => keys.reduce((before, key) => before.then(() => page.keyboard.press(key)), Promise.resolve())
  const find = (role, name) => page.getByRole(role, { name, exact: typeof name === 'string' })
  const isAt = async wanted => await wanted.count() === 1 && wanted.evaluate(element => element === document.activeElement)
  /** Presses Tab until the control has the focus, or fails if the whole panel went by. */
  async function reach(role, name, key = 'Tab') {
    const wanted = find(role, name)
    await wanted.waitFor()
    for (let pressed = 0; pressed < 150; pressed++) {
      if (await isAt(wanted)) return wanted
      await press(key)
    }
    throw new Error(`Tab never reached the ${role} "${name}".`)
  }
  const type = text => page.keyboard.type(text)
  /** Replaces the text of the field that has the focus. */
  const retype = async text => { await press('ControlOrMeta+a'); await type(text) }
  /** Presses Apply if it is on, without moving the focus, so a test can go on where it was. Waits until nothing is on its way. */
  const apply = async () => {
    const press = () => page.evaluate(() => { const button = [...document.querySelectorAll('.dialog-footer button')].find(item => item.textContent === 'Apply'); if (button?.getAttribute('aria-disabled') !== 'true') button?.click(); return document.getElementById('state')?.textContent })
    for (const end = Date.now() + 5000; !/^(Applied|Nothing)/.test(await press()) && Date.now() < end;) await new Promise(done => setTimeout(done, 50))
  }
  return { press, find, reach, type, retype, apply }
}

/** Every element that takes the focus and has no role or no name, as a screen reader gets them. */
export async function withoutName(page) {
  const session = await page.context().newCDPSession(page)
  await session.send('Accessibility.enable')
  const { nodes } = await session.send('Accessibility.getFullAXTree')
  await session.detach()
  const focusable = nodes.filter(node => !node.ignored && node.properties?.some(property => property.name === 'focusable' && property.value.value) && node.role.value !== 'RootWebArea')
  const bad = focusable.filter(node => !node.name?.value?.trim() || ['generic', 'none', 'GenericContainer'].includes(node.role.value))
  return { count: focusable.length, bad: bad.map(node => `${node.role.value} "${node.name?.value ?? ''}"`) }
}
