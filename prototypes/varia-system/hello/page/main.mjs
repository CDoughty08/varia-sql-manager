import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow } from 'electron'

async function open() {
  const window = new BrowserWindow({ width: 640, height: 400 })
  await window.loadFile(fileURLToPath(new URL('page.html', import.meta.url)))
  const seen = await window.webContents.executeJavaScript('({ text: document.querySelector("h1").textContent, width: document.querySelector("h1").offsetWidth, node: typeof process })')
  console.log(`Electron ${process.versions.electron} on ${process.platform} shows ${JSON.stringify(seen)}`)
  writeFileSync(process.env.VARIA_PROOF_CASES, JSON.stringify([
    { name: 'the page is drawn', passed: seen.text === 'Hello from a proof' && seen.width > 0 },
    { name: 'the page has no Node', passed: seen.node === 'undefined' }
  ]))
  app.exit(0)
}

app.enableSandbox()
// Not awaited here: Electron becomes ready only after this file has been read to its end.
app.whenReady().then(open).catch(error => { console.error(error); app.exit(1) })
