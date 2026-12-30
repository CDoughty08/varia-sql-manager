// Help › Check for Updates against a loopback feed (VARIA_TEST_UPDATE_FEED, honoured only in unpackaged smoke runs):
// a filter's page in place of the manifest shows as a failure with its remedy, then a real manifest downloads with
// progress in the status bar, verifies, and Restart to Update closes the app and "installs" (the test feed's install
// writes update-applied.json instead of running the file).
import { electron, expect, within } from './fixtures/smoke.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { loadReleaseArchive } from './release-notes.mjs'
import { gettingStartedSmoke } from './fixtures/help.mjs'
import { pressToClose, clickToClose, aboutDialog, backendReady, caretStatus, inputModeStatus, memoryBreakdown, memoryIndicator, movePane, dockPopoutBack, popoutTab, popoutTabs, quickInputBox, releaseNotesPage, statusBar, toastMessage, toasts, dialogClosed, dialogWindow } from './fixtures/ui.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'updates-profile-'))
// Keep default checkAutomatically: true so the automatic startup check runs end-to-end against the redirecting feed.
await writeFile(join(profile, 'settings.json'), JSON.stringify({ version: 1, values: {} }))

const archive = await loadReleaseArchive()
const packageVersion = JSON.parse(await readFile('package.json', 'utf8')).version
const nextMajor = Math.max(...[packageVersion, ...archive.map(record => record.version)].map(version => Number(version.split('.')[0]))) + 1
const version = `${nextMajor}.0.0`, name = `Varia-SQL-Manager-${version}-Windows-x64-Setup.exe`
const payload = randomBytes(3 * 1024 * 1024)
const manifest = { schema: 2, version, assets: ['x64', 'arm64'].map(arch => ({ name, kind: 'win-setup', arch, size: payload.length, sha512: createHash('sha512').update(payload).digest('base64') })) }
let mode = 'portal'
const served = []
const server = createServer(async (request, response) => {
  served.push(request.url)
  // Exercise real 302 redirects (matching GitHub's /releases/latest/download/ -> /releases/download/ -> CDN hops).
  if (request.url === '/varia-update-v2.json') {
    response.writeHead(302, { location: `/releases/download/v${version}/varia-update-v2.json` })
    response.end()
    return
  }
  if (request.url === `/releases/download/v${version}/varia-update-v2.json`) {
    if (mode === 'portal') { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<html><body>This site is blocked by your organization.</body></html>'); return }
    response.writeHead(200, { 'content-type': 'application/octet-stream' })
    response.end(JSON.stringify(manifest))
    return
  }
  if (request.url === `/download/v${version}/${name}`) {
    response.writeHead(302, { location: `/assets/${name}` })
    response.end()
    return
  }
  if (request.url === `/assets/${name}`) {
    // Slow enough for the status bar to show progress: 24 chunks, 100 ms apart.
    response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(payload.length) })
    const size = Math.ceil(payload.length / 24)
    for (let at = 0; at < payload.length; at += size) { response.write(payload.subarray(at, at + size)); await delay(100) }
    response.end()
    return
  }
  response.writeHead(404).end()
})
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
const feed = `http://127.0.0.1:${server.address().port}/`

const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_UPDATE_FEED: feed, VARIA_TEST_UPDATE_KIND: 'nsis', VARIA_TEST_UPDATE_FIRST_CHECK_MS: '200' }
delete env.ELECTRON_RUN_AS_NODE
const failures = []
const application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error('Updates suite exceeded its time limit.'); application.process()?.kill(); process.exitCode = 1 }, 180000)
try {
  const page = await application.firstWindow()
  page.setDefaultTimeout(15000)
  page.on('pageerror', error => failures.push(error.message))
  await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
  const menu = id => application.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu().getMenuItemById(itemId)
    if (!item) throw new Error('Menu item missing: ' + itemId)
    item.click()
  }, id)
  const bar = statusBar(page)
  // Automatic startup check runs on its own, follows the 302 manifest redirect, and reports a quiet status-bar error (no toast).
  const autoFailed = bar.getByRole('button', { name: 'Update check failed' })
  await expect(autoFailed).toBeVisible({ timeout: 15000 })
  await expect(autoFailed).toHaveAttribute('title', /content filter.*HTML page/)
  await expect(toasts(page)).toHaveCount(0)
  if (!served.includes('/varia-update-v2.json') || !served.includes(`/releases/download/v${version}/varia-update-v2.json`)) {
    throw new Error(`Startup automatic update check did not follow the 302 redirect: ${served.join(', ')}`)
  }
  await gettingStartedSmoke(page, menu, application)

  // About works through Help and the palette, follows update pushes, and exposes no arbitrary external-link API.
  await application.evaluate(async ({ shell, clipboard }) => {
    globalThis.aboutSmoke = { openExternal: shell.openExternal, writeText: clipboard.writeText, clipboard: await clipboard.readText(), urls: [] }
    shell.openExternal = async url => { globalThis.aboutSmoke.urls.push(url) }
  })
  await menu('help.about')
  // About opens in a dialog window of its own.
  // Each opening is a window of its own: `aboutWindow` and `about` follow the latest.
  let aboutWindow = await dialogWindow(application, 'About Varia')
  let about = aboutDialog(aboutWindow)
  await expect(about).toBeVisible()
  const currentVersion = await application.evaluate(({ app }) => app.getVersion())
  const installedNotes = archive.find(record => record.version === currentVersion)
  if (!installedNotes) throw new Error('The running version has no bundled release record.')
  const description = about.getByText('A focused workspace for SQL Server and BigQuery.', { exact: true })
  await expect(description).toBeInViewport({ ratio: 1 })
  expect(await description.evaluate(line => line.scrollWidth <= line.clientWidth && line.scrollHeight <= line.clientHeight)).toBe(true)
  await expect(about).toContainText(`Version ${currentVersion}`)
  await expect(about.getByRole('button', { name: 'Done', exact: true })).toBeFocused()
  const aboutFooter = await aboutWindow.evaluate(() => {
    const box = document.querySelector('[role="dialog"]').getBoundingClientRect()
    const done = [...document.querySelectorAll('[role="dialog"] button')].find(item => item.textContent?.trim() === 'Done')?.getBoundingClientRect()
    return { compatMode: document.compatMode, dialogBottomGap: innerHeight - box.bottom, rightGap: done ? innerWidth - done.right : null, bottomGap: done ? innerHeight - done.bottom : null }
  })
  expect(aboutFooter.compatMode).toBe('CSS1Compat')
  expect(Math.abs(aboutFooter.dialogBottomGap)).toBeLessThan(1)
  expect(Math.abs(aboutFooter.rightGap - 16)).toBeLessThan(1)
  expect(Math.abs(aboutFooter.bottomGap - 8)).toBeLessThan(1)
  // Tab wraps inside the dialog (to the title bar's close button; macOS has its traffic lights instead), and Shift+Tab comes back to Done.
  await aboutWindow.keyboard.press('Tab')
  if (process.platform === 'darwin') await expect(about.getByRole('button', { name: 'Done', exact: true })).not.toBeFocused()
  else await expect(about.getByRole('button', { name: 'Close About Varia', exact: true })).toBeFocused()
  expect(await aboutWindow.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true)
  await aboutWindow.keyboard.press('Shift+Tab')
  await expect(about.getByRole('button', { name: 'Done', exact: true })).toBeFocused()
  expect(await application.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows().find(item => item.getTitle() === 'About Varia SQL Manager'); return window && { resizable: window.isResizable(), parent: !!window.getParentWindow() } })).toEqual({ resizable: false, parent: true })
  await about.screenshot({ path: 'artifacts/about-dialog.png' })
  // The license line, and its two documents: main opens only its own LICENSE and THIRD-PARTY-NOTICES.txt, never a path from the page.
  await expect(about).toContainText('MIT License · © 2026 Cody Doughty')
  await application.evaluate(({ shell }) => { globalThis.aboutDocuments = { openPath: shell.openPath, paths: [] }; shell.openPath = async path => { globalThis.aboutDocuments.paths.push(path); return '' } })
  await about.getByRole('button', { name: 'License', exact: true }).click()
  await about.getByRole('button', { name: 'Third-Party Notices', exact: true }).click()
  await expect.poll(() => application.evaluate(() => globalThis.aboutDocuments.paths.map(path => path.split(/[\\/]/).at(-1)))).toEqual(['LICENSE', 'THIRD-PARTY-NOTICES.txt'])
  const refusedDocument = await page.evaluate(() => window.varia.openProductDocument('../settings.json'))
  if (refusedDocument.ok) throw new Error('About accepted a renderer-supplied document path.')
  expect(await application.evaluate(({ shell }) => { shell.openPath = globalThis.aboutDocuments.openPath; return globalThis.aboutDocuments.paths.length })).toBe(2)
  await about.getByRole('button', { name: 'Copy Version Details', exact: true }).click()
  await expect(about).toContainText('Details copied.')
  const safeCopy = await application.evaluate(async ({ clipboard }, runningVersion) => {
    const text = await clipboard.readText()
    return text.startsWith(`Varia SQL Manager ${runningVersion}\nPlatform: `) && text.split('\n').length === 4
  }, currentVersion)
  if (!safeCopy) throw new Error('About did not copy the expected application-only details.')
  await application.evaluate(({ clipboard }) => { clipboard.writeText = async () => { throw new Error('Clipboard unavailable in About smoke test.') } })
  await about.getByRole('button', { name: 'Copy Version Details', exact: true }).click()
  await expect(about).toContainText('The details could not be copied.')
  await application.evaluate(async ({ clipboard }) => {
    clipboard.writeText = globalThis.aboutSmoke.writeText
    await clipboard.writeText(globalThis.aboutSmoke.clipboard)
  })
  await about.getByRole('button', { name: 'Project on GitHub', exact: true }).click()
  await about.getByRole('button', { name: 'Report an Issue', exact: true }).click()
  await about.screenshot({ path: 'artifacts/about-dialog-copy-failure.png' })
  await clickToClose(about.getByRole('button', { name: 'Release Notes', exact: true }))
  await dialogClosed(aboutWindow, 'About Varia')
  const notes = releaseNotesPage(page)
  await expect(notes).toBeVisible()
  const versionPicker = notes.getByRole('combobox', { name: 'Release Version', exact: true })
  await expect(versionPicker).toHaveValue(currentVersion)
  await expect(versionPicker).toBeFocused()
  await expect(notes).toContainText(installedNotes.summary)
  await expect(notes.getByRole('heading', { name: installedNotes.changes[0].title, exact: true }).first()).toBeVisible()
  await notes.screenshot({ path: 'artifacts/release-notes.png' })
  const sectionButtons = notes.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button')
  if (await sectionButtons.count() > 1) {
    await sectionButtons.last().click()
    await expect(sectionButtons.last()).toHaveAttribute('aria-current', 'location')
    const content = notes.getByRole('region', { name: 'Release Notes sections', exact: true })
    const scrollTop = await content.evaluate(element => element.scrollTop)
    await menu('help.releaseNotes')
    await expect(sectionButtons.last()).toHaveAttribute('aria-current', 'location')
    await expect.poll(() => content.evaluate(element => element.scrollTop)).toBe(scrollTop)
    await sectionButtons.first().click()
  }
  // Select All takes the notes and nothing else of the window.
  await notes.getByRole('region', { name: 'Release Notes sections', exact: true }).focus()
  await page.keyboard.press('ControlOrMeta+A')
  const selection = () => page.evaluate(() => getSelection().toString())
  await expect.poll(selection).toContain(installedNotes.changes.at(-1).title)
  // By place, not by words: the notes may name any part of the window.
  expect(await notes.evaluate(element => element.contains(getSelection().getRangeAt(0).commonAncestorContainer)), 'Select All stays inside the release notes').toBe(true)
  await page.evaluate(() => { getSelection().removeAllRanges() })
  const history = archive.find(record => record.version !== currentVersion)
  if (history) {
    await notes.getByRole('combobox', { name: 'Release Version', exact: true }).selectOption(history.version)
    await expect(notes).toContainText(history.summary)
    await expect(notes.getByRole('heading', { name: history.changes[0].title, exact: true }).first()).toBeVisible()
    await notes.getByRole('combobox', { name: 'Release Version', exact: true }).selectOption(currentVersion)
  }
  await menu('theme.mode.light')
  await notes.screenshot({ path: 'artifacts/release-notes-light.png' })
  await menu('theme.mode.dark')
  await notes.getByRole('button', { name: 'Release Downloads', exact: true }).click()
  const refused = await page.evaluate(() => window.varia.openProductLink('https://example.invalid'))
  if (refused.ok) throw new Error('About accepted a renderer-supplied external URL.')
  const links = await application.evaluate(() => globalThis.aboutSmoke.urls)
  if (links.join('\n') !== ['https://github.com/CDoughty08/varia-sql-manager', 'https://github.com/CDoughty08/varia-sql-manager/issues/new', 'https://github.com/CDoughty08/varia-sql-manager/releases/latest'].join('\n')) throw new Error('About opened an unexpected destination.')
  await application.evaluate(({ shell }) => { shell.openExternal = globalThis.aboutSmoke.openExternal })
  // A palette in a popout opens this document in the main window and brings that window forward.
  const opened = application.waitForEvent('window', { timeout: 30000 })
  await movePane(page, 'explorer', 'window')
  const popout = await opened
  await expect(popoutTabs(popout)).toBeVisible()
  await popoutTab(popout, 'explorer').click()
  await page.evaluate(() => {
    globalThis.releaseSmokeFocus = { original: window.focus, count: 0 }
    window.focus = () => { globalThis.releaseSmokeFocus.count++; globalThis.releaseSmokeFocus.original.call(window) }
  })
  await popout.keyboard.press('F1')
  await quickInputBox(popout).fill('> Release Notes')
  await popout.keyboard.press('Enter')
  await expect(notes).toBeVisible()
  await expect.poll(() => page.evaluate(() => globalThis.releaseSmokeFocus.count)).toBeGreaterThan(0)
  await page.evaluate(() => { window.focus = globalThis.releaseSmokeFocus.original })
  await popout.keyboard.press('F1')
  await quickInputBox(popout).fill('> Getting Started')
  await popout.keyboard.press('Enter')
  await expect(page.getByRole('searchbox', { name: 'Find a Guide', exact: true })).toBeFocused()
  await dockPopoutBack(popout)
  await page.keyboard.press('F1')
  await quickInputBox(page).fill('> About Varia')
  await page.keyboard.press('Enter')
  aboutWindow = await dialogWindow(application, 'About Varia')
  about = aboutDialog(aboutWindow)
  await expect(about).toBeVisible()
  await expect(about).toContainText('Could not check for updates')
  const beforeAboutRetry = served.length
  await about.getByRole('button', { name: 'Try Again', exact: true }).click()
  await expect.poll(() => served.length).toBeGreaterThanOrEqual(beforeAboutRetry + 2)
  await expect(about).toContainText('Could not check for updates')
  const aboutRetryButton = about.getByRole('button', { name: 'Try Again', exact: true })
  await expect(aboutRetryButton).toBeVisible()
  await expect(aboutRetryButton).not.toHaveAttribute('aria-disabled', 'true')
  // The box grows with the long failure text instead of leaving its button outside.
  const updateBox = window => aboutDialog(window).getByRole('region', { name: 'Application updates', exact: true })
  const failedBox = await updateBox(aboutWindow).evaluate(box => ({ height: box.offsetHeight, width: box.offsetWidth, overflow: box.scrollHeight - box.clientHeight }))
  expect(failedBox.overflow).toBe(0)
  await pressToClose(aboutWindow, 'Escape')
  await dialogClosed(aboutWindow, 'About Varia')

  // A content filter's page where the manifest should be: the failure, its remedy and its details.
  await menu('file.new')
  await expect(caretStatus(page)).toBeVisible()
  await expect(inputModeStatus(page)).toBeVisible()
  await memoryIndicator(page).click()
  await expect(memoryBreakdown(page)).toBeVisible()
  await menu('help.checkForUpdates')
  const failed = toasts(page).filter({ hasText: 'not Varia\'s release manifest' })
  await expect(failed).toBeVisible()
  await expect(toastMessage(failed)).toContainText('release-assets.githubusercontent.com')
  await expect(failed.getByRole('button', { name: 'Open releases page' })).toBeVisible()
  // Notifications retain their pointer targets even when Memory is pinned directly underneath.
  await expect(memoryBreakdown(page)).toBeVisible()
  await failed.getByRole('button', { name: 'Try again', exact: true }).click({ trial: true })
  await failed.getByRole('button', { name: 'Open releases page', exact: true }).click({ trial: true })
  const retry = bar.getByRole('button', { name: 'Update check failed' })
  await expect(retry).toBeVisible()
  await expect(retry).toHaveAttribute('title', /content filter.*HTML page/)
  await page.screenshot({ path: 'artifacts/updates-blocked.png' })

  // The real manifest: Try again from the status bar downloads, with progress, and verifies.
  const positions = () => Promise.all([caretStatus(page), inputModeStatus(page), memoryIndicator(page)].map(
    item => item.evaluate(button => Math.round(button.getBoundingClientRect().left))))
  const beforeRetry = await positions()
  mode = 'feed'
  await retry.click()
  const progress = bar.getByRole('progressbar', { name: 'Downloading update' })
  await expect(progress).toBeVisible()
  await expect(progress).toContainText(/Downloading update \d+%/)
  expect(await positions()).toEqual(beforeRetry)
  await expect.poll(async () => Number(await progress.getAttribute('aria-valuenow') ?? -1)).toBeGreaterThan(0)
  const restart = bar.getByRole('button', { name: `Restart to update to ${version}` })
  await expect(restart).toBeVisible({ timeout: 30000 })
  expect(await positions()).toEqual(beforeRetry)
  await expect(toasts(page).filter({ hasText: `Varia SQL Manager ${version} is ready to install.` })).toBeVisible()
  await toasts(page).filter({ hasText: `Varia SQL Manager ${version} is ready to install.` }).getByRole('button', { name: 'Release notes', exact: true }).click()
  await expect(notes).toContainText(`Notes for ${version} are not bundled with this copy`)
  await expect(notes.getByRole('region', { name: 'Release Notes sections', exact: true })).toHaveCount(0)
  await notes.screenshot({ path: 'artifacts/release-notes-unavailable.png' })
  await notes.getByRole('button', { name: `Read installed version ${currentVersion}`, exact: true }).click()
  await expect(notes).toContainText(installedNotes.summary)
  await menu('help.about')
  aboutWindow = await dialogWindow(application, 'About Varia')
  about = aboutDialog(aboutWindow)
  await expect(about).toContainText(`Version ${version} is ready`)
  const restartAction = about.getByRole('button', { name: 'Restart to Update', exact: true })
  await expect(restartAction).toBeEnabled()
  const readyHeading = updateBox(aboutWindow).getByRole('heading', { name: `Version ${version} is ready`, exact: true })
  expect(Math.abs((await restartAction.boundingBox()).x - (await readyHeading.boundingBox()).x)).toBeLessThan(1)
  const border = button => button.evaluate(element => getComputedStyle(element).borderTop)
  expect(await border(restartAction)).toBe(await border(about.getByRole('button', { name: 'Copy Version Details', exact: true })))
  // At rest everything fits without a scroll bar, with room kept for the progress bar.
  const readyBox = await updateBox(aboutWindow).evaluate(box => ({ height: box.offsetHeight, width: box.offsetWidth, scrolls: box.parentElement.scrollHeight - box.parentElement.clientHeight }))
  expect(readyBox.height).toBeGreaterThanOrEqual(128)
  expect(failedBox.height).toBeGreaterThan(readyBox.height)
  expect(readyBox.scrolls).toBe(0)
  // Whether or not the failure needed the scroll bar, nothing narrowed for it.
  expect(failedBox.width).toBe(readyBox.width)
  await about.screenshot({ path: 'artifacts/about-update-ready.png' })
  await page.screenshot({ path: 'artifacts/updates-ready.png' })
  const state = await page.evaluate(async () => (await window.varia.getUpdateState()).value)
  if (state.status !== 'ready' || state.version !== version) throw new Error(`Unexpected update state: ${JSON.stringify(state)}`)
  const downloaded = await readFile(join(profile, 'updates', name))
  if (!downloaded.equals(payload)) throw new Error('The downloaded update differs from the served file.')
  if (served.filter(url => url.startsWith('/download/')).length !== 1 || served.filter(url => url.startsWith('/assets/')).length !== 1) {
    throw new Error(`Unexpected asset redirect/download count: ${served.join(', ')}`)
  }

  // Restart to Update closes the app as File › Exit does, then installs.
  const exited = new Promise(resolveExit => application.process().once('exit', resolveExit))
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await clickToClose(about.getByRole('button', { name: 'Restart to Update', exact: true }))
  await within(exited, 30000, () => { throw new Error('Restart to Update did not close the app.') })
  const applied = JSON.parse(await readFile(join(profile, 'update-applied.json'), 'utf8'))
  if (applied.kind !== 'nsis' || applied.version !== version || applied.file !== name) throw new Error(`Unexpected install: ${JSON.stringify(applied)}`)
  if ((await readdir(join(profile, 'updates'))).some(file => file.endsWith('.partial'))) throw new Error('A partial download was left behind.')
  if (failures.length) throw new Error(`Page errors: ${failures.join('; ')}`)
  console.log('Getting Started: searchable guides, scoped live references, fictional samples, Options navigation, popout focus, themes and narrow reduced-motion layout. About: focus, safe support details and fixed links. Release notes: offline installed/history content, preserved same-release section/scroll, themes, exact advertised-version unavailability and independent downloads. Updates: blocked-feed remedy, verified download and restart through About.')
} finally {
  clearTimeout(watchdog)
  server.close()
  await within(application.evaluate(async ({ shell, clipboard }) => {
    if (globalThis.aboutSmoke) { shell.openExternal = globalThis.aboutSmoke.openExternal; clipboard.writeText = globalThis.aboutSmoke.writeText; await clipboard.writeText(globalThis.aboutSmoke.clipboard) }
  }).catch(() => {}), 2000)
  await application.close().catch(() => {})
}
