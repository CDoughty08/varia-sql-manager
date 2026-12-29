// The window around the panel. It reads the saved description and the saved step, and hands questions to the process of
// the extension. It never opens the compiled file itself.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, ipcMain, protocol } from 'electron'
import { fits } from './answers.mjs'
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

let saving = Promise.resolve()
/** Writes the step, and never half of it. Windows refuses to replace a file that a scanner has open for a moment. */
async function write(saved) {
  await writeFile(stepFile + '.new', JSON.stringify(saved, null, 2))
  for (let left = 40; ; left--) {
    try { await rename(stepFile + '.new', stepFile); return } catch (error) { if (!left || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error }
    await new Promise(done => setTimeout(done, 50))
  }
}
/** One after the other, so two of them never write into the same file. If it cannot be written, that is an answer, and the panel stays open with it. */
const save = saved => saving = saving.then(() => write(saved)).then(() => ({ ok: true }), error => { console.error(`The step was not saved: ${error.message}`); return { ok: false, message: `The step could not be written${error.code ? ` (${error.code})` : ''}. Nothing was applied.` } })

// Which methods the page may ask for, and what each of them has to answer.
const methods = new Map([
  ...step.settings.flatMap(setting => [[setting.list, answer => fits.list(answer)], [setting.describe?.method, answer => fits.describe(answer)], [setting.button?.method, answer => fits.button(answer, setting)]]),
  ...step.samples.map(sample => [sample.method, answer => fits.sample(answer)]), ...step.views.map(view => [view.method, answer => fits.view(answer)])
].filter(([method]) => method))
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
  answer('ask', async ({ id, method, draft, search }) => {
    if (!Number.isInteger(id) || !methods.has(method)) throw new Error('The description has no such method.')
    // Only here a connection gets its text, on its way to the process of the extension. The page knows only names.
    const settings = Object.fromEntries(Object.entries(draft.settings).flatMap(([name, setting]) => {
      if (setting.value === undefined || step.settings.find(item => item.id === name)?.control !== 'connection') return [[name, setting]]
      const text = start.connections[setting.value]
      return text === undefined ? [] : [[name, { value: { name: setting.value, text } }]]
    }))
    const said = await extension.ask({ id, step: step.id, method, draft: { ...draft, settings }, search })
    return said.ok && !methods.get(method)(said.result) ? { ok: false, why: 'failed', message: 'The extension answered with something else than what belongs here.' } : said
  })
  ipcMain.on('cancel', (event, id) => { if (trusted(event)) extension.cancel(id) })
  answer('save', save)
  // Closing by hand goes through the page, which asks first if something is not applied. This is its own word, so nothing asks again.
  ipcMain.on('close', event => { if (trusted(event)) window.destroy() })
  await window.loadURL(page)
  if (start.shown) writeFileSync(start.shown, '')
}

app.enableSandbox()
app.setPath('userData', join(start.project, 'browser'))
// Says that this folder is in use, so that nobody empties it under the window.
const openFile = join(start.project, 'open.pid')
writeFileSync(openFile, String(process.pid))
app.on('will-quit', () => rmSync(openFile, { force: true }))
app.on('window-all-closed', async () => { extension.stop(); await saving; app.quit() })
app.whenReady().then(open).catch(error => { console.error(error); app.exit(1) })
