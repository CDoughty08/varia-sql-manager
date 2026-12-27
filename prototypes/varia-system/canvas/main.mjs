// The Electron side: opens the built page in the sandbox as the app does, then runs the checks or the timing.
import { mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { app, BrowserWindow, protocol } from 'electron'
import { checkPage } from './page-check.mjs'
import { checkEdits } from './page-edit.mjs'
import { timePage } from './page-timing.mjs'

const [mode, folder] = process.argv.slice(2)
const kinds = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' }

protocol.registerSchemesAsPrivileged([{ scheme: 'proof', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
app.enableSandbox()
const byHand = process.env.VARIA_PROOF_BY_HAND === '1'
// A covered window gets no frames, and then nothing here would go on. Frames that are timed by hand need the window in
// front anyway, so there the browser stays as it is.
if (!byHand) { app.commandLine.appendSwitch('disable-backgrounding-occluded-windows'); app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion') }
const coveredFor = 30_000
// A new profile each time, so no cache is left from an earlier start.
app.setPath('userData', join(folder, '..', 'profile'))

async function run() {
  protocol.handle('proof', async request => {
    const file = normalize(join(folder, decodeURIComponent(new URL(request.url).pathname)))
    if (!file.startsWith(normalize(folder) + sep)) return new Response('', { status: 404 })
    try { return new Response(await readFile(file), { headers: { 'content-type': kinds[extname(file)] ?? 'application/octet-stream' } }) } catch { return new Response('', { status: 404 }) }
  })
  const open = async ({ steps = 500, ...options } = {}) => {
    const window = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, backgroundColor: '#16181d', webPreferences: { backgroundThrottling: byHand }, ...options })
    let covered
    window.setMenu(null)
    window.webContents.on('console-message', ({ level, message }) => {
      if (level === 'error') console.log(`page: ${message}`)
      if (message === 'visibility: hidden') covered = setTimeout(() => { console.error(`The window was covered, minimized or on a locked screen for ${coveredFor / 1000} seconds, so it got no frames. Leave it in view and run this again.`); app.exit(1) }, coveredFor)
      if (message === 'visibility: visible') clearTimeout(covered)
    })
    // A page also says that it is hidden when the next one takes its place.
    window.webContents.on('did-finish-load', () => clearTimeout(covered))
    window.on('closed', () => clearTimeout(covered))
    window.webContents.on('render-process-gone', (_event, { reason }) => { console.error(`The page ended: ${reason}`); app.exit(1) })
    await load(window, steps)
    return window
  }
  const load = async (window, steps) => {
    await window.loadURL(`proof://page/index.html?steps=${steps}`)
    return window.webContents.executeJavaScript('window.proof.opened')
  }
  const cases = await { check: checkPage, edit: checkEdits, time: timePage }[mode]({ open, load })
  for (const { name, passed, detail } of cases) if (!passed) console.log(`FAILED ${name}: ${detail ?? ''}`)
  mkdirSync(process.env.VARIA_PROOF_OUT, { recursive: true })
  writeFileSync(process.env.VARIA_PROOF_CASES, JSON.stringify(cases))
  app.exit(0)
}

app.on('window-all-closed', () => {})
app.whenReady().then(run).catch(error => { console.error(error); app.exit(1) })
