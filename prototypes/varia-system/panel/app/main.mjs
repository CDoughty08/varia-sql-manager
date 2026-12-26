// The window around the panel. It reads the saved description and the saved step, and hands questions to the process of
// the extension. It never opens the compiled file itself.
import { existsSync, readFileSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, ipcMain, protocol } from 'electron'
import { ExtensionProcess } from './extension-process.mjs'

/** Folders, the id of the step, and the text of each connection. Not on the command line, where other users could read it. */
const start = JSON.parse(process.env.VARIA_PANEL_START)
delete process.env.VARIA_PANEL_START
const read = file => JSON.parse(readFileSync(join(start.project, file), 'utf8'))
const context = read('context.json'), stepFile = join(start.project, 'step.json')
const { description, step } = start.extensions.map(name => read(`descriptions/${name}.json`)).flatMap(file => file.format === 1 ? file.steps.map(item => ({ description: file, step: item })) : []).find(item => item.step.id === start.step)
const extension = new ExtensionProcess({ host: start.host, file: join(start.project, 'extensions', description.extension, `${description.extension}.dll`), seconds: start.seconds })
// The tests read how often a process was started.
globalThis.extension = extension

let latest, saving
/** Writes the newest state, and never half of it. Windows refuses to replace a file that a scanner has open for a moment. */
async function save() {
  while (latest) {
    const text = latest
    latest = undefined
    await writeFile(stepFile + '.new', text)
    for (let left = 40; ; left--) {
      try { await rename(stepFile + '.new', stepFile); break } catch (error) { if (!left || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error }
      await new Promise(done => setTimeout(done, 50))
    }
  }
}
const saveSoon = saved => { latest = JSON.stringify(saved, null, 2); saving ??= save().catch(error => console.error(`The step was not saved: ${error.message}`)).finally(() => { saving = undefined }) }

const methods = new Set([...step.settings.flatMap(setting => [setting.list, setting.describe?.method]), ...step.views.map(view => view.method)].filter(Boolean))
const page = 'panel://app/', types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.ttf': 'font/ttf' }
// The editor writes its colours into style elements.
const policy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; worker-src 'self'"
protocol.registerSchemesAsPrivileged([{ scheme: 'panel', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

async function open() {
  const root = resolve(start.page)
  protocol.handle('panel', async request => {
    const path = resolve(root, '.' + decodeURIComponent(new URL(request.url).pathname).replace(/^\/$/, '/index.html'))
    if (!path.startsWith(root + sep)) return new Response(null, { status: 404 })
    try { return new Response(await readFile(path), { headers: { 'content-type': types[extname(path)] ?? 'application/octet-stream', 'content-security-policy': policy, 'x-content-type-options': 'nosniff' } }) } catch { return new Response(null, { status: 404 }) }
  })
  const window = new BrowserWindow({ width: 620, height: 860, backgroundColor: '#1b1b1f', autoHideMenuBar: true, webPreferences: { preload: fileURLToPath(new URL('preload.cjs', import.meta.url)), sandbox: true, contextIsolation: true } })
  window.removeMenu()
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())

  const trusted = event => event.senderFrame === window.webContents.mainFrame && event.senderFrame.url.startsWith(page)
  const answer = (name, run) => ipcMain.handle(name, (event, value) => { if (!trusted(event)) throw new Error('Not the page of the panel.'); return run(value) })
  answer('open', () => ({ step, context, saved: existsSync(stepFile) ? read('step.json') : null }))
  answer('ask', ({ id, method, draft, search }) => {
    if (!Number.isInteger(id) || !methods.has(method)) throw new Error('The description has no such method.')
    // Only here a connection gets its text, on its way to the process of the extension. The page knows only names.
    const settings = Object.fromEntries(Object.entries(draft.settings).flatMap(([name, setting]) => {
      if (setting.value === undefined || step.settings.find(item => item.id === name)?.control !== 'connection') return [[name, setting]]
      const text = start.connections[setting.value]
      return text === undefined ? [] : [[name, { value: { name: setting.value, text } }]]
    }))
    return extension.ask({ id, step: step.id, method, draft: { ...draft, settings }, search })
  })
  ipcMain.on('cancel', (event, id) => { if (trusted(event)) extension.cancel(id) })
  ipcMain.on('save', (event, saved) => { if (trusted(event)) saveSoon(saved) })
  await window.loadURL(page)
}

app.enableSandbox()
app.setPath('userData', join(start.project, 'browser'))
app.on('window-all-closed', async () => { extension.stop(); await saving; app.quit() })
app.whenReady().then(open).catch(error => { console.error(error); app.exit(1) })
