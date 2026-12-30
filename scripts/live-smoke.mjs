// Live views in the real app on the fake backend's debug.synthetic source (tests/fixtures/backend.mjs, workbench mode),
// through window.__variaLive: ticks arrive and are acknowledged one at a time; a hidden window pauses the view within
// 3 s and its frames stop; showing it resumes the view with a gap in its history; switching tabs pauses the tab's view;
// closing the owner tab ends its view; a killed backend reports the view lost, and Reconnect brings it back on the new
// connection. Smoke windows keep background throttling off, so the page is always visible to itself: the test hook
// stands in for minimizing. Last, Object Explorer's status chips: the fake backend's explorer source, steered by
// explorer-status.json in the control directory, puts state chips on a server and a database row, which follow a change
// on the next samples without reloading the tree; the view pauses with a hidden window, and F5 samples it at once.
import { electron, expect, within } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { liveProbes } from '../src/shared/live/catalog.ts'
import { expandExplorerPath, explorerRow } from './fixtures/explorer-tree.mjs'
import { activeDocumentName, backendBanner, backendReady, clickToClose, connectDialogWindow, dialogClosed, documentTab, documentTabs, environmentPill, explorerLabel, explorerSublabel, explorerTree, part, queryStatus, statusBar, statusChips, submitConnect, toolbarButton } from './fixtures/ui.mjs'
import { parseCalls } from './fixtures/call-log.mjs'

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'live-profile-'))
const control = await mkdtemp(resolve('artifacts', 'live-control-'))
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BACKEND: 'workbench', VARIA_TEST_NODE: process.execPath, VARIA_TEST_BACKEND_DIR: control }
delete env.ELECTRON_RUN_AS_NODE
let step = 'launch'
const app = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error(`Live suite timed out during: ${step}.`); app.process()?.kill(); process.exit(1) }, 300_000)
const page = await app.firstWindow()
page.setDefaultTimeout(15000)
const failures = []
page.on('pageerror', error => failures.push(error.message))

const live = (method, ...args) => page.evaluate(([name, values]) => window.__variaLive[name](...values), [method, args])
const frames = id => live('frames', id)
const snapshot = id => live('snapshot', id)
const calls = async () => parseCalls(await readFile(join(control, 'calls.jsonl'), 'utf8').catch(() => ''))
const liveCalls = async method => (await calls()).filter(call => call.method === method)
/** The synthetic views' subscriptions: every connection also asks for Object Explorer's status (refused until the last step). */
const syntheticSubscribes = async () => (await liveCalls('live.subscribe')).filter(call => call.params.source === 'debug.synthetic')
const backendState = () => app.evaluate(() => globalThis.__variaTest.state())
const sleep = ms => new Promise(done => setTimeout(done, ms))
const queryTabs = () => documentTabs(page).getByRole('tab')
const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
/** The view's ticks stay where they are for `ms`: nothing is sampled. */
async function stays(id, ms = 600) {
  const before = (await frames(id)).ticks
  await sleep(ms)
  expect((await frames(id)).ticks).toBe(before)
}
async function connect(password = 'live-smoke-password', server = 'live-server', environment = undefined) {
  await toolbarButton(page, 'Connect').click()
  const { window, dialog } = await connectDialogWindow(app)
  await dialog.getByLabel('Server Name', { exact: true }).fill(server)
  await dialog.getByLabel('Authentication', { exact: true }).selectOption('sql')
  await dialog.getByLabel('Login', { exact: true }).fill('reader')
  await dialog.getByLabel('Password', { exact: true }).fill(password)
  await dialog.getByLabel('Trust server certificate', { exact: true }).check()
  if (environment) await dialog.getByLabel('Environment', { exact: true }).selectOption(environment)
  await submitConnect(window, dialog)
}

try {
  await expect(backendReady(page, 'fake')).toBeVisible({ timeout: 30000 })
  await connect()
  await expect(queryStatus(page)).toContainText('live-server')
  // Background throttling is off in smoke runs, so the hidden window counts as visible: only the hook can hide it.
  expect(await page.evaluate(() => document.visibilityState)).toBe('visible')

  step = 'ticks'
  const id = await live('subscribeSynthetic', { tickMs: 50, rows: 5 })
  await expect.poll(async () => (await frames(id)).ticks).toBeGreaterThanOrEqual(5)
  const first = await snapshot(id)
  expect(first).toMatchObject({ status: 'live', subscriptionId: id })
  expect(Object.values(first.probes).map(probe => probe.state)).toEqual(['fresh', 'fresh', 'fresh'])
  // The tab's own connection, and each frame acknowledged in turn: seq goes up one at a time, and the stream keeps going.
  const subscribed = await syntheticSubscribes()
  expect(subscribed).toHaveLength(1)
  expect(subscribed[0].params).toMatchObject({ subscriptionId: id, source: 'debug.synthetic', args: { tickMs: 50, rows: 5 } })
  const counted = await frames(id)
  expect(counted.lastSeq).toBe(counted.events - 1)
  await expect.poll(async () => (await live('table', id, 'debug.synthetic.table'))?.state).toBe('complete')
  expect((await live('table', id, 'debug.synthetic.table')).descriptor.rowsAvailable).toBe(5)
  expect((await live('ring', id, 'debug.synthetic.metrics')).length).toBeGreaterThanOrEqual(5)
  console.log('Live ticks passed: a view on the tab\'s connection, every frame applied and acknowledged in turn.')

  step = 'hidden window'
  const hiddenAt = Date.now()
  await live('setPageHidden', true)
  await expect.poll(async () => (await frames(id)).lastPatch, { timeout: 3000 }).toEqual({ paused: true })
  expect(Date.now() - hiddenAt).toBeLessThan(3000)
  await expect.poll(async () => (await snapshot(id)).status).toBe('paused')
  expect((await snapshot(id)).pausedBy).toBe('hidden')
  await sleep(200)
  await stays(id)
  const gaps = (await live('ring', id, 'debug.synthetic.metrics')).gaps
  await live('setPageHidden', false)
  await expect.poll(async () => (await frames(id)).lastPatch).toEqual({ paused: false })
  const resumed = (await frames(id)).ticks
  await expect.poll(async () => (await frames(id)).ticks).toBeGreaterThan(resumed + 2)
  expect((await snapshot(id)).status).toBe('live')
  // The first sample after the pause starts a new stretch of history.
  expect((await live('ring', id, 'debug.synthetic.metrics')).gaps).toBe(gaps + 1)
  expect((await liveCalls('live.update')).map(call => call.params.paused)).toEqual([true, false])
  console.log('Hidden window passed: paused within 3 s, no frames while hidden, resumed with a gap when shown.')

  step = 'tab switch'
  const owner = await activeDocumentName(page)
  await page.keyboard.press(mod + '+N')
  await expect(queryTabs()).toHaveCount(2)
  await expect.poll(async () => (await snapshot(id)).status, { timeout: 5000 }).toBe('paused')
  await stays(id)
  await documentTab(page, owner).click()
  await expect.poll(async () => (await snapshot(id)).status).toBe('live')
  console.log('Tab switch passed: the view paused while its tab was not showing and resumed when it was.')

  step = 'close owner'
  // A second view owned by the new tab ends when that tab closes.
  await queryTabs().nth(1).click()
  const second = await live('subscribeSynthetic', { tickMs: 50, probes: ['debug.synthetic.status'] })
  await expect.poll(async () => (await frames(second))?.ticks ?? 0).toBeGreaterThanOrEqual(2)
  expect((await snapshot()).handles).toHaveLength(2)
  await page.keyboard.press(mod + '+W')
  await expect(queryTabs()).toHaveCount(1)
  await expect.poll(async () => (await snapshot()).handles.map(handle => handle.id)).toEqual([id])
  await expect.poll(() => page.evaluate(() => window.__variaResults.liveStreams)).toBe(1)
  await expect.poll(async () => (await snapshot(id)).status).toBe('live')
  console.log('Closing the owner tab passed: its view ended and released its stream; the other view kept going.')

  step = 'backend lost'
  const lostGeneration = (await backendState()).generation
  await app.evaluate(() => globalThis.__variaTest.kill())
  await expect.poll(async () => (await snapshot(id)).status, { timeout: 30000 }).toBe('lost')
  expect((await snapshot(id)).error.code).toMatch(/^(BACKEND_LOST|RESULT_UNAVAILABLE)$/)
  await expect.poll(async () => { const state = await backendState(); return state.status === 'ready' && state.generation > lostGeneration }, { timeout: 30000 }).toBe(true)
  // Nothing comes back by itself: the view's connection went with its backend.
  await sleep(500)
  expect((await snapshot(id)).status).toBe('lost')
  const history = (await live('ring', id, 'debug.synthetic.metrics')).length
  await backendBanner(page).getByRole('button', { name: 'Reconnect…', exact: true }).click()
  const { window: reconnectWin, dialog } = await connectDialogWindow(app)
  await expect(dialog.getByLabel('Server Name', { exact: true })).toHaveValue('live-server')
  await dialog.getByLabel('Password', { exact: true }).fill('live-smoke-password')
  await clickToClose(dialog.getByRole('button', { name: 'Update Credentials and Reconnect', exact: true }))
  await dialogClosed(reconnectWin, 'Connect')
  await expect.poll(async () => (await snapshot(id)).status, { timeout: 15000 }).toBe('live')
  const back = await snapshot(id)
  expect(back.connectionId).not.toBe(first.connectionId)
  expect(back.subscriptionId).not.toBe(id)
  const resubscribed = await syntheticSubscribes()
  expect(resubscribed.at(-1)).toMatchObject({ generation: lostGeneration + 1, params: { connectionId: back.connectionId, subscriptionId: back.subscriptionId } })
  await expect.poll(async () => (await live('ring', id, 'debug.synthetic.metrics')).length).toBeGreaterThan(history)
  console.log('Backend loss passed: the view reported lost, kept its history, and Reconnect resubscribed on the new connection.')

  await live('dispose', id)
  await expect.poll(() => page.evaluate(() => window.__variaResults.liveStreams)).toBe(0)

  step = 'explorer status'
  // A database restoring with a single user, two Agent jobs and a healthy group, as the fake backend's explorer source reads them.
  const cue = join(control, 'explorer-status.json')
  await writeFile(cue, JSON.stringify({ databases: [['AppData', 1, 1, 0, 0]], progress: [['AppData', 'RESTORE DATABASE', 42]], jobs: 2, groups: [['AG1', 2, 1]] }))
  // A Production connection, so its PROD tag shares the server row with the chips.
  await connect('live-smoke-password', 'status-server', 'Production')
  const statusServer = await explorerRow(page, 'status-server')
  await expect(statusChips(statusServer)).toHaveText(['2 Agent jobs', 'AG1 healthy'])
  await expect(statusServer).toHaveAttribute('aria-label', /, SQL Server Agent: 2 jobs running, Availability groups: AG1 healthy, Production environment$/)
  const explorerSubscribe = (await liveCalls('live.subscribe')).filter(call => call.params.source === 'explorer').at(-1)
  expect(explorerSubscribe.params.probes.map(probe => probe.probe)).toEqual(['explorer.databases', 'explorer.progress', 'explorer.agent', 'explorer.availability', 'explorer.agentService'])
  await expandExplorerPath(page, 'status-server', 'Databases')
  const appData = await explorerRow(page, 'status-server', 'Databases', 'AppData')
  await expect(statusChips(appData)).toHaveText(['RESTORING 42 %', 'SINGLE USER'])
  // The chips say the state: no listing sublabel, and the row name says it in words, dimmed as unavailable.
  await expect(appData).toHaveAttribute('aria-label', 'AppData (Restoring 42 %, Single user), unavailable')
  await expect(explorerSublabel(appData)).toHaveCount(0)
  await expect(appData).toHaveAttribute('title', /Its state changed since Databases loaded\. Refresh Databases to update it\./)
  // A pane narrower than 30em shows only each row's first chip, rather than every chip cut to a letter or two. At the
  // default pane width the chip that shows keeps its count (RESTORING 42 % keeps its percentage), and the server's PROD tag
  // keeps its word whole beside the chips: the label gives up the row's empty space first, and the chips give way, not the tag.
  const narrow = await statusServer.evaluate(row => row.getBoundingClientRect().width < 30 * parseFloat(getComputedStyle(row).fontSize))
  await expect(statusChips(statusServer).first()).toBeVisible()
  await expect(statusChips(statusServer).nth(1)).toBeVisible({ visible: !narrow })
  await expect(statusChips(appData).nth(1)).toBeVisible({ visible: !narrow })
  await explorerTree(page).screenshot({ path: resolve('artifacts', 'explorer-status.png') })
  // Each part of the server row, for a failure's message: its width, and whether its text is cut.
  const parts = [part.explorerLabel, part.explorerSublabel, part.explorerEnd, part.explorerChips, part.statusPillValue, part.statusPillLabel, part.explorerDot].join(', ')
  const layout = await statusServer.evaluate((row, parts) => [...row.querySelectorAll(parts)].map(element => `${element.className} ${Math.round(element.getBoundingClientRect().width)}${element.scrollWidth > element.clientWidth ? ' cut' : ''}`).join(', ')
    + ` (row ${Math.round(row.getBoundingClientRect().width)} px)`, parts)
  // Whether an element's text is whole and it ends inside the box that clips it.
  const shown = (locator, clip) => locator.evaluate((element, clip) => element.scrollWidth <= element.clientWidth && element.getBoundingClientRect().right <= element.closest(clip).getBoundingClientRect().right + 0.5, clip)
  // How a one-line row shares out its room, as fractional layout widths: what its name, its first chip and that chip's glyph
  // and count need; the name's share (.oe-label: short of room, the name keeps the smaller of its text and min(35cqw, 10em));
  // and the room that share leaves the chip: the row's content less what comes before the name, the share, the gaps up to
  // the row's end, and the end's padding.
  const fit = row => row.evaluate((row, part) => {
    const width = element => element.getBoundingClientRect().width
    const outer = element => { const box = getComputedStyle(element); return width(element) + parseFloat(box.marginLeft) + parseFloat(box.marginRight) }
    const unconstrained = (element, parent) => {
      Object.assign(element.style, { position: 'absolute', left: '0', top: '0', width: 'auto', maxWidth: 'none', visibility: 'hidden' })
      // First, as a narrow row shows no chip after the first.
      parent.prepend(element)
      const size = width(element)
      element.remove()
      return size
    }
    const style = getComputedStyle(row), name = row.querySelector(part.explorerLabel), end = row.querySelector(part.explorerEnd), chips = end.querySelector(part.explorerChips)
    const first = chips.querySelector(part.statusPill), bare = first.cloneNode(true)
    bare.querySelector(part.statusPillLabel).remove()
    const content = width(row) - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
    const nameNeeded = unconstrained(name.cloneNode(true), row), share = Math.min(0.35 * content, 10 * parseFloat(getComputedStyle(name).fontSize)), kept = Math.min(nameNeeded, share)
    const inFlow = [...row.children].filter(element => getComputedStyle(element).position !== 'absolute' && !element.matches(part.explorerChipsRoom)), from = inFlow.indexOf(name), to = inFlow.indexOf(end)
    const gap = parseFloat(style.columnGap), endStyle = getComputedStyle(end)
    const before = name.getBoundingClientRect().left - row.getBoundingClientRect().left - parseFloat(style.paddingLeft)
    const between = inFlow.slice(from + 1, to).reduce((sum, element) => sum + (element.matches(part.explorerSublabel) ? 0 : outer(element)), gap * (to - from))
    const value = first.querySelector(part.statusPillValue), chip = first.getBoundingClientRect()
    return {
      name: width(name), nameNeeded, share, kept, room: content - before - kept - between - parseFloat(endStyle.paddingLeft),
      chip: chip.width, chipNeeds: unconstrained(first.cloneNode(true), chips), countNeeds: unconstrained(bare, chips), space: chip.left - name.getBoundingClientRect().right,
      countInside: !!value && value.getBoundingClientRect().right <= chips.getBoundingClientRect().right + 0.5
    }
  }, part)
  // On a one-line row the chip has its word where the name's share leaves it room, and else its glyph and count, with no
  // empty space between it and a cut name. On the 2-line server band, Line 1 keeps the server name, PROD and the dot
  // unclipped, while Line 2 gives live chips dedicated room beside the sublabel.
  await expect(statusChips(appData).first()).toHaveText('RESTORING 42 %')
  await expect(statusChips(statusServer).first().locator(part.statusPillValue)).toHaveText('2')
  const appRoom = await fit(appData), appMessage = `AppData: ${JSON.stringify(appRoom)}; server row: ${layout}`
  expect(Math.abs(appRoom.chip - (appRoom.room >= appRoom.chipNeeds ? appRoom.chipNeeds : appRoom.countNeeds)), appMessage).toBeLessThan(2)
  expect(appRoom.name, appMessage).toBeGreaterThan(appRoom.kept - 0.5)
  if (appRoom.name < appRoom.nameNeeded - 0.5) expect(appRoom.space, appMessage).toBeLessThan(9)
  if (appRoom.room >= appRoom.countNeeds) expect(appRoom.countInside, appMessage).toBe(true)
  // Both rows' counts stay whole, and the 2-line server band keeps chips inside Line 2 and PROD + dot whole on Line 1.
  expect(await shown(statusChips(appData).first().locator(part.statusPillValue), part.explorerChips), layout).toBe(true)
  expect(await shown(statusChips(statusServer).first().locator(part.statusPillValue), part.explorerChips), layout).toBe(true)
  expect(await statusServer.evaluate((row, part) => {
    const sub = row.querySelector(part.explorerServerSub), chips = sub?.querySelector(part.explorerChips)
    return !!sub && !!chips && chips.getBoundingClientRect().right <= sub.getBoundingClientRect().right + 0.5
  }, part), layout).toBe(true)
  // At any width, beside an address too long for the line, a server's chip has its word whole or not at all, and its count.
  const words = await statusServer.evaluate((row, part) => {
    const sub = row.querySelector(part.explorerServerSub), address = sub.querySelector(part.explorerSublabel), chips = sub.querySelector(part.explorerChips)
    const label = chips.querySelector(part.statusPillLabel), value = chips.querySelector(part.statusPillValue), text = address.textContent, before = row.style.width
    const range = row.ownerDocument.createRange(), seen = { whole: 0, gone: 0, cut: [] }
    range.selectNodeContents(label)
    address.textContent = '10.20.30.40 · corp.example'
    for (let width = 170; width <= 480; width += 5) {
      row.style.width = `${width}px`
      const box = label.getBoundingClientRect().width, count = value.getBoundingClientRect(), room = chips.getBoundingClientRect()
      const inside = count.left >= room.left - 0.5 && count.right <= room.right + 0.5
      if (inside && box < 0.5) seen.gone++
      else if (inside && box >= range.getBoundingClientRect().width - 0.5) seen.whole++
      else seen.cut.push([width, box, inside])
    }
    address.textContent = text
    row.style.width = before
    return seen
  }, part)
  expect(words.cut).toEqual([])
  expect(Math.min(words.whole, words.gone), JSON.stringify(words)).toBeGreaterThan(0)
  // So has the chip of a one-line row: a database's, pinned or not, and a login's, whose name keeps more of the row. A cut
  // name reaches up to its chip, or to the row's end without one, at every width. Words of several lengths, as each stops
  // fitting at its own width; one without a count too.
  const pinned = part.explorerPinnedItem, fixed = part.explorerStaticChips
  for (const [kinds, word] of [[[]], [[pinned]], [[fixed]], [[pinned, fixed]], ...['SINGLE USER', 'RECOVERING', 'RECOVERY PENDING'].map(word => [[pinned], word]), [[pinned, fixed], 'CONNECT DENIED']]) {
    const kind = [...kinds, word].join(' ')
    const swept = await appData.evaluate((row, { part, kinds, word }) => {
      const pill = row.querySelector(part.statusPill), label = pill.querySelector(part.statusPillLabel), value = pill.querySelector(part.statusPillValue), glyph = pill.firstElementChild
      const end = row.querySelector(part.explorerEnd), name = row.querySelector(part.explorerLabel), text = name.textContent, before = row.style.width
      const range = row.ownerDocument.createRange(), seen = { whole: 0, gone: 0, cut: [], again: [], apart: [] }
      const added = kinds.filter(kind => !row.matches(kind)).map(kind => kind.slice(1)), pinned = kinds.includes(part.explorerPinnedItem), button = row.ownerDocument.createElement('span')
      const said = label.textContent, digits = row.style.getPropertyValue('--oe-first-digits')
      if (word) {
        label.textContent = word
        value.style.display = 'none'
        row.style.setProperty('--oe-first-digits', '0')
      }
      range.selectNodeContents(label)
      row.classList.add(...added)
      // A pinned row's button.
      button.className = part.explorerActions.slice(1)
      button.append(row.ownerDocument.createElement('button'))
      if (pinned) end.append(button)
      name.textContent = 'Customer_Orders_Archive_2009'
      for (let width = 170; width <= 640; width += 2) {
        row.style.width = `${width}px`
        const box = pill.getBoundingClientRect(), outer = end.getBoundingClientRect(), inside = element => { const { left, right } = element.getBoundingClientRect(); return left >= box.left - 0.5 && right <= box.right + 0.5 }
        // The word's box holds the gap before it, which its text is indented by.
        const words = range.getBoundingClientRect(), shown = label.getBoundingClientRect(), fits = (word || inside(value)) && box.left >= outer.left - 0.5 && box.right <= outer.right + 0.5
        const line = row.getBoundingClientRect(), shownName = name.getBoundingClientRect(), gone = box.top >= line.bottom - 0.5
        const space = (gone ? line.right - parseFloat(getComputedStyle(row).paddingRight) : box.left) - shownName.right
        if (name.scrollWidth > name.clientWidth + 1 && space > (gone ? 1.5 : 9)) seen.apart.push([width, space])
        // Without room for the glyph and the count the whole chip wraps out of the row, but never a pinned row's, with its
        // button, in a pane of the least width (its rows are some 185 px).
        if (gone) { if (pinned && width >= 185) seen.cut.push([width, 'gone']); continue }
        if (fits && shown.width <= parseFloat(getComputedStyle(label).textIndent) + 1 && inside(glyph)) { seen.gone++; if (seen.whole) seen.again.push(width) }
        else if (fits && shown.width >= words.width - 0.5 && words.right <= shown.right + 0.5) seen.whole++
        else seen.cut.push([width, box.width, shown.width, words.width])
      }
      button.remove()
      name.textContent = text
      row.classList.remove(...added)
      if (word) {
        label.textContent = said
        value.style.display = ''
        row.style.setProperty('--oe-first-digits', digits)
      }
      row.style.width = before
      return seen
    }, { part, kinds, word })
    expect(swept.cut, kind).toEqual([])
    expect(swept.apart, kind).toEqual([])
    // Nor does a wider pane take a word away again.
    expect(swept.again, kind).toEqual([])
    expect(Math.min(swept.whole, swept.gone), `${kind} ${JSON.stringify(swept)}`).toBeGreaterThan(0)
  }
  // A chip after the first shows whole or not at all, pinned or not, also with a word shorter than the first one's count.
  for (const kind of ['', pinned]) {
    const later = await appData.evaluate((row, { part, kind }) => {
      const pill = row.querySelector(part.statusPill), value = pill.querySelector(part.statusPillValue), end = row.querySelector(part.explorerEnd), before = row.style.width
      const counted = value.textContent, digits = row.style.getPropertyValue('--oe-first-digits'), second = pill.cloneNode(true), button = row.ownerDocument.createElement('span')
      const added = kind && !row.matches(kind) ? [kind.slice(1)] : [], range = row.ownerDocument.createRange(), seen = { whole: 0, gone: 0, cut: [], again: [] }
      const label = second.querySelector(part.statusPillLabel)
      value.textContent = '100 %'
      row.style.setProperty('--oe-first-digits', '5')
      label.textContent = 'STANDBY'
      second.querySelector(part.statusPillValue).remove()
      pill.after(second)
      range.selectNodeContents(label)
      row.classList.add(...added)
      button.className = part.explorerActions.slice(1)
      button.append(row.ownerDocument.createElement('button'))
      if (kind) end.append(button)
      for (let width = 170; width <= 1000; width += 5) {
        row.style.width = `${width}px`
        const box = second.getBoundingClientRect(), shown = label.getBoundingClientRect(), words = range.getBoundingClientRect()
        if (!box.width || box.top >= row.getBoundingClientRect().bottom - 0.5) { seen.gone++; if (seen.whole) seen.again.push(width) }
        else if (words.width > 0 && shown.width >= words.width - 0.5 && words.left >= box.left - 0.5 && words.right <= Math.min(box.right, shown.right) + 0.5) seen.whole++
        else seen.cut.push([width, box.width, shown.width, words.width])
      }
      button.remove()
      second.remove()
      row.classList.remove(...added)
      value.textContent = counted
      row.style.setProperty('--oe-first-digits', digits)
      row.style.width = before
      return seen
    }, { part, kind })
    expect([later.cut, later.again], kind).toEqual([[], []])
    expect(Math.min(later.whole, later.gone), `${kind} ${JSON.stringify(later)}`).toBeGreaterThan(0)
  }
  // A sublabel beside chips takes no room while the name is cut, and shows once it is whole.
  const besides = await appData.evaluate((row, part) => {
    const name = row.querySelector(part.explorerLabel), sublabel = row.ownerDocument.createElement('span'), named = name.textContent, before = row.style.width, seen = { cut: 0, early: [], shown: 0 }
    sublabel.className = part.explorerSublabel.slice(1)
    sublabel.textContent = 'Agent XPs disabled'
    name.textContent = 'Customer_Orders_Archive_2009'
    row.querySelector(part.explorerChipsRoom).before(sublabel)
    for (let width = 170; width <= 640; width += 2) {
      row.style.width = `${width}px`
      const room = sublabel.getBoundingClientRect().width
      if (name.scrollWidth > name.clientWidth) {
        seen.cut++
        if (room > 0.5) seen.early.push([width, room])
      }
      if (room > 1) seen.shown++
    }
    sublabel.remove()
    name.textContent = named
    row.style.width = before
    return seen
  }, part)
  expect(besides.early).toEqual([])
  expect(Math.min(besides.cut, besides.shown), JSON.stringify(besides)).toBeGreaterThan(0)
  // Beside a short name the word shows in the narrowest pane too: no width leaves it out where it fits.
  expect(await appData.evaluate((row, part) => {
    const label = row.querySelector(part.statusPillLabel), text = label.textContent, name = row.querySelector(part.explorerLabel), named = name.textContent, before = row.style.width, range = row.ownerDocument.createRange()
    label.textContent = 'RO'
    name.textContent = 'A'
    row.style.width = '200px'
    range.selectNodeContents(label)
    const letters = range.getBoundingClientRect(), whole = letters.width > 0 && letters.right <= label.getBoundingClientRect().right + 0.5
    label.textContent = text
    name.textContent = named
    row.style.width = before
    return whole
  }, part)).toBe(true)
  // A server's name with room beside it is whole, however short the part before its cut; without room, that part goes first.
  const cuts = await statusServer.evaluate((row, part) => {
    const name = row.querySelector(part.explorerLabel), kept = [...name.childNodes], box = row.ownerDocument.createElement('span'), before = row.style.width
    box.className = part.middleEllipsis.slice(1)
    for (const text of ['SQLP', 'ROD01\\SALES']) box.append(Object.assign(row.ownerDocument.createElement('span'), { textContent: text }))
    name.replaceChildren(box)
    const cut = () => [...box.children].map(element => element.scrollWidth > element.clientWidth)
    row.style.width = '480px'
    const roomy = cut()
    box.style.width = `${box.getBoundingClientRect().width - 10}px`
    const result = [roomy, cut()]
    // With less room than the suffix needs, its final digits still distinguish cluster nodes.
    box.firstElementChild.textContent = 'PROD-SQLCLUSTER-EU'
    const suffix = box.lastElementChild
    suffix.textContent = '-WEST-01'
    box.style.width = '4em'
    const range = row.ownerDocument.createRange()
    range.setStart(suffix.firstChild, 5)
    range.setEnd(suffix.firstChild, 8)
    const digits = range.getBoundingClientRect(), visible = suffix.getBoundingClientRect()
    const keepsEnd = digits.width > 0 && digits.left >= visible.left - 0.5 && digits.right <= visible.right + 0.5
    name.replaceChildren(...kept)
    row.style.width = before
    return { result, keepsEnd }
  }, part)
  expect(cuts).toEqual({ result: [[false, false], [true, false]], keepsEnd: true })
  const prod = environmentPill(statusServer, 'explorer')
  await expect(prod).toHaveText('PROD')
  expect([await shown(prod.locator(part.statusPillLabel), part.explorerRow), await shown(statusServer.locator(part.explorerDot), part.explorerRow)], layout).toEqual([true, true])
  console.log('Object Explorer status chips at the default pane width: ' + layout)
  // The server changes: the next samples move the chips, and the tree is not listed again.
  const listings = (await calls()).filter(call => call.method === 'explorer.children').length
  // The fake backend samples each probe at its catalogue default, so a change shows within that probe's interval: 5 s for
  // database states, 10 s for Agent jobs and availability groups, which is longer than Linux's default 5 s wait.
  const sampled = (...probes) => ({ timeout: Math.max(...probes.map(probe => liveProbes[probe].intervalMs.default)) + 5000 })
  await writeFile(cue, JSON.stringify({ databases: [['AppData', 0, 0, 1, 0]], jobs: 0, groups: [['AG1', 1, 2]] }))
  await expect(statusChips(appData)).toHaveText(['READ-ONLY'], sampled('explorer.databases'))
  await expect(appData).toHaveAttribute('aria-label', 'AppData (Read-only)')
  await expect(statusChips(statusServer)).toHaveText(['AG1 partially healthy'], sampled('explorer.agent', 'explorer.availability'))
  expect((await calls()).filter(call => call.method === 'explorer.children').length).toBe(listings)
  const explorerUpdates = async () => (await liveCalls('live.update')).filter(call => call.params.subscriptionId === explorerSubscribe.params.subscriptionId).map(call => call.params)
  // Hidden, the view pauses as every live view does; shown, it resumes.
  await live('setPageHidden', true)
  await expect.poll(explorerUpdates, { timeout: 5000 }).toContainEqual(expect.objectContaining({ paused: true }))
  await live('setPageHidden', false)
  await expect.poll(async () => (await explorerUpdates()).at(-1)).toMatchObject({ paused: false })
  // F5 on the server reloads its rows and samples its status at once.
  await explorerLabel(statusServer).click()
  await page.keyboard.press('F5')
  await expect.poll(async () => (await explorerUpdates()).at(-1)).toMatchObject({ refresh: true })
  await expect(statusChips(statusServer)).toHaveText(['AG1 partially healthy'])
  console.log('Object Explorer status passed: chips on the server and a database row from the explorer source, following a change without a tree reload, paused while hidden, and sampled by F5.')
  expect(failures).toEqual([])
  console.log('Live views passed.')
} finally {
  clearTimeout(watchdog)
  await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) }).catch(() => {})
  await within(app.close(), 15000, () => app.process()?.kill()).catch(() => {})
  await rm(profile, { recursive: true, force: true }).catch(() => {})
  await rm(control, { recursive: true, force: true }).catch(() => {})
}
