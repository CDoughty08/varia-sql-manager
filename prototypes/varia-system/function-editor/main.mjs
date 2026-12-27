// The Electron side: opens the built page in the sandbox as the app does. "draw" lets the scripts draw, "look" is for a person.
import { mkdirSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'
import { app, BrowserWindow, protocol } from 'electron'
import { drawBoth } from './draw.mjs'

const [mode, folder] = process.argv.slice(2), scripted = mode === 'draw'
const kinds = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }

protocol.registerSchemesAsPrivileged([{ scheme: 'proof', privileges: { standard: true, secure: true, supportFetchAPI: true } }])
app.enableSandbox()
// A covered window gets no frames, and then a script would wait forever.
if (scripted) { app.commandLine.appendSwitch('disable-backgrounding-occluded-windows'); app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion') }
// A new profile each time, so no cache is left from an earlier start.
app.setPath('userData', join(folder, '..', 'profile'))

const open = async () => {
  const window = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, show: !scripted, title: 'A Function', backgroundColor: '#16181d', webPreferences: { backgroundThrottling: !scripted } })
  window.setMenu(null)
  let covered
  window.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error') console.log(`page: ${message}`)
    if (scripted && message === 'visibility: hidden') covered = setTimeout(() => { console.error('The window was covered, minimized or on a locked screen for 30 seconds, so it got no frames. Leave it in view and run this again.'); app.exit(1) }, 30_000)
    if (message === 'visibility: visible') clearTimeout(covered)
  })
  window.on('closed', () => clearTimeout(covered))
  window.webContents.on('render-process-gone', (_event, { reason }) => { console.error(`The page ended: ${reason}`); app.exit(1) })
  // The window opens without taking the keys away from whoever sits here.
  if (scripted) window.showInactive()
  await window.loadURL('proof://page/index.html')
  if (scripted) {
    // The page still acts as if it had the keys. Before a page is there, this ends the renderer.
    window.webContents.debugger.attach()
    await window.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  }
  await window.webContents.executeJavaScript('window.proof.opened')
  return window
}

app.on('window-all-closed', () => { if (!scripted) app.quit() })
app.whenReady().then(async () => {
  protocol.handle('proof', async request => {
    const file = normalize(join(folder, decodeURIComponent(new URL(request.url).pathname)))
    if (!file.startsWith(normalize(folder) + sep)) return new Response('', { status: 404 })
    try { return new Response(await readFile(file), { headers: { 'content-type': kinds[extname(file)] ?? 'application/octet-stream' } }) } catch { return new Response('', { status: 404 }) }
  })
  if (!scripted) { await open(); return }
  mkdirSync(process.env.VARIA_PROOF_OUT, { recursive: true })
  const cases = await drawBoth(open)
  for (const { name, passed, detail } of cases) if (!passed) console.log(`FAILED ${name}: ${detail ?? ''}`)
  writeFileSync(process.env.VARIA_PROOF_CASES, JSON.stringify(cases))
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
