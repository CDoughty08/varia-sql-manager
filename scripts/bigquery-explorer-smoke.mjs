// BigQuery's Object Explorer end to end against the loopback REST fake (scripts/fixtures/bigquery-rest.mjs with `objects`,
// as VARIA_TEST_BIGQUERY_ENDPOINT: emulator mode, so no Google project or credential is involved) through the Release
// backend: the connection lists its billing project, the dataset its folders and their objects from the free REST
// listers, a table's Columns expand a STRUCT to its fields, Preview Rows reads a table's rows with tabledata.list and no
// job, a view's menu leaves Preview Rows out, Script View as › SELECT To writes the template locally, and Properties shows
// a table's facts from tables.get (docs/bigquery.md, Object Explorer). A second backend start on the same profile searches the
// saved index before the dataset's listing answers and reads no object's details again (docs/object-search.md, Reloading a
// BigQuery index). No assertion depends on absolute pixel sizes.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { startBigQueryRest } from './fixtures/bigquery-rest.mjs'
import { databaseLook } from './fixtures/saved-index.mjs'
import { resizeContent } from './fixtures/window-resize.mjs'
import { chooseExplorerMenuItem, expandExplorerPath, explorerMenuItems, explorerRow } from './fixtures/explorer-tree.mjs'
import { backendReady, connectDialogWindow, documentFrame, editorText, editorTextbox, expectPeekColumnsShortcut, explorerSearchBox, explorerSearchHits, explorerSearchIndexLine, gridCell, objectSearchBox, objectSearchHits, objectSearchIndexLines, outputStatus, part, peekCard, placesDuring, queryStatus, quickInput, resultGrid, serverTypeChoice, submitConnect, toolbarButton } from './fixtures/ui.mjs'

await mkdir(resolve('artifacts', 'review-screenshots', 'pr-4'), { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'bigquery-explorer-profile-'))
const fake = await startBigQueryRest({ rows: 10, objects: true })
// The saved index needs a key store: off Windows the test one stands in for the system's.
const env = { ...process.env, VARIA_SMOKE_TEST: '1', VARIA_TEST_USER_DATA: profile, VARIA_TEST_BIGQUERY_ENDPOINT: fake.endpoint, ...process.platform === 'win32' ? {} : { VARIA_TEST_SAFE_STORAGE: 'test' } }
delete env.ELECTRON_RUN_AS_NODE
delete env.VARIA_TEST_BACKEND
delete env.VARIA_TEST_BIGQUERY_STORAGE_ENDPOINT
const application = await electron.launch({ args: ['.'], env, chromiumSandbox: process.getuid?.() !== 0 })
const watchdog = setTimeout(() => { console.error('BigQuery Explorer suite exceeded its time limit.'); application.process()?.kill(); process.exit(1) }, 300_000)
const page = await application.firstWindow()
page.setDefaultTimeout(30000)
const failures = []
page.on('pageerror', error => failures.push(error.message))
const { project, dataset } = fake
const datasetPath = [project, project, dataset]
// Monaco draws spaces as no-break spaces.
const queryText = async () => (await editorText(page)).replaceAll(String.fromCharCode(0xa0), ' ')

const connectProject = async () => {
  await expect(backendReady(page)).toBeVisible({ timeout: 30000 })
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
  // Query tabs opened here are unsaved at quit: Don't Save.
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false }) })
  await toolbarButton(page, 'Connect').click()
  const { window: connectWindow, dialog: connect } = await connectDialogWindow(application)
  const bigQueryType = serverTypeChoice(connect, 'BigQuery')
  await bigQueryType.click()
  await expect(connect.getByText(/^Emulator account /)).toBeVisible({ timeout: 20000 })
  await connect.getByLabel('Project', { exact: true }).fill(project)
  await connect.getByLabel('Default dataset', { exact: true }).fill(dataset)
  await submitConnect(connectWindow, connect, { timeout: 30000 })
}

try {
  await connectProject()

  // The connection lists its billing project, the project its dataset, the dataset its six folders and their objects.
  await expandExplorerPath(page, ...datasetPath)
  // A region that cannot fit beside a long dataset name drops below the clipped row, leaving no sliver.
  const datasetRow = await explorerRow(page, ...datasetPath)
  expect(await datasetRow.evaluate((row, part) => {
    const name = row.querySelector(part.explorerLabel), region = row.querySelector(part.explorerSublabel)
    const label = [...name.childNodes], location = [...region.childNodes], width = row.style.width
    try {
      name.textContent = 'marketing_attribution_and_campaigns_by_country'
      region.textContent = 'europe-west4'
      row.style.width = '46em'
      const fits = region.getBoundingClientRect().top < row.getBoundingClientRect().bottom && region.scrollWidth <= region.clientWidth
      row.style.width = '18em'
      const hidden = region.getBoundingClientRect().top >= row.getBoundingClientRect().bottom && getComputedStyle(row).overflowY === 'clip'
      return { fits, hidden }
    } finally {
      name.replaceChildren(...label)
      region.replaceChildren(...location)
      row.style.width = width
    }
  }, part)).toEqual({ fits: true, hidden: true })
  for (const folder of ['Tables', 'Views', 'Materialized Views', 'External Tables', 'Routines', 'Models']) await explorerRow(page, ...datasetPath, folder)
  await expandExplorerPath(page, ...datasetPath, 'Tables')
  await explorerRow(page, ...datasetPath, 'Tables', 'orders')
  await expandExplorerPath(page, ...datasetPath, 'Views')
  await explorerRow(page, ...datasetPath, 'Views', 'daily')
  await expandExplorerPath(page, ...datasetPath, 'Routines')
  await explorerRow(page, ...datasetPath, 'Routines', 'to_cents')
  await expandExplorerPath(page, ...datasetPath, 'Models')
  await explorerRow(page, ...datasetPath, 'Models', 'churn')
  console.log('BigQuery Explorer checks: the project, dataset, folders, tables, views, routines and models list from the REST listers.')

  // Columns from tables.get's schema; a STRUCT column expands to its fields.
  await expandExplorerPath(page, ...datasetPath, 'Tables', 'orders', 'Columns', 'address')
  await explorerRow(page, ...datasetPath, 'Tables', 'orders', 'Columns', 'id')
  await explorerRow(page, ...datasetPath, 'Tables', 'orders', 'Columns', 'address', 'city')
  console.log('BigQuery Explorer checks: a table\'s Columns come from its schema and a STRUCT expands to its fields.')

  // Peek counts the three top-level columns, keeping the shortcut digit on the other side of the label.
  const tableRow = [...datasetPath, 'Tables', 'orders']
  await (await explorerRow(page, ...tableRow)).locator(part.explorerRowText).first().click()
  await page.keyboard.press('Space')
  const card = peekCard(page, 'orders')
  await expect(card).toBeFocused()
  await expectPeekColumnsShortcut(card, 3, 'Columns (3 columns)')
  await page.keyboard.press('Escape')
  await expect(card).toBeHidden()

  // Preview Rows: a new query tab with the SELECT it stands for, filled from tabledata.list, with no job.
  await chooseExplorerMenuItem(page, tableRow, 'Preview Rows')
  await expect.poll(queryText, { timeout: 30000 }).toContain('LIMIT 1000')
  const preview = resultGrid(page, 'Result 1')
  await expect(gridCell(preview, 0, 1)).toHaveText('Ada', { timeout: 30000 })
  await expect(gridCell(preview, 2, 1)).toHaveText('Edsger')
  await expect(outputStatus(page)).toContainText(/^Completed · /)
  expect(fake.inserted).toEqual([])
  expect(fake.reads.some(read => read.table === 'orders')).toBe(true)
  console.log('BigQuery Explorer checks: Preview Rows reads a table\'s rows with tabledata.list, free and with no job.')

  // A view has no stored rows to list: its menu leaves Preview Rows out and offers Script View as instead.
  const viewRow = [...datasetPath, 'Views', 'daily']
  const viewItems = await explorerMenuItems(page, ...viewRow)
  expect(viewItems.names).not.toContain('Preview Rows')
  expect(viewItems.names).toContain('Script View as')
  await page.keyboard.press('Escape')
  await chooseExplorerMenuItem(page, viewRow, ['Script View as', 'SELECT To', 'New Query Editor Window'])
  await expect.poll(queryText, { timeout: 30000 }).toContain(`\`${project}\`.\`${dataset}\`.\`daily\``)
  expect(fake.inserted).toEqual([])
  console.log('BigQuery Explorer checks: a view\'s menu has no Preview Rows, and Script View as › SELECT To writes its template with no job.')

  // Properties: the table's structured facts from tables.get in the unified ObjectInspectorFrame, with zero billed jobs.
  await chooseExplorerMenuItem(page, tableRow, 'Properties')
  const properties = documentFrame(page, 'orders')
  await expect(properties).toContainText('customer', { timeout: 30000 })
  await expect(properties).toContainText(/DAY/)
  await expect(properties.getByRole('tab', { name: 'Overview', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(properties.getByRole('complementary', { name: 'Vitals', exact: true })).toContainText(/DAY/)
  await properties.getByRole('tab', { name: 'Storage & Layout', exact: true }).click()
  await expect(properties.getByRole('tabpanel')).toContainText('customer')
  await properties.getByRole('tab', { name: /^Columns/ }).click()
  await expect(properties.getByRole('button', { name: 'Expand all', exact: true })).toBeVisible()

  // At the smallest window the header of a table with an ordinary name is full, and in a wider one its path is cut short: a failed
  // refresh's chip fits in it whole, and neither it nor its going moves the tabs under it or the name after the path.
  const size = await page.evaluate(() => [innerWidth, innerHeight])
  await chooseExplorerMenuItem(page, [...datasetPath, 'Tables', 'customer_orders_daily'], 'Properties')
  const full = documentFrame(page, 'customer_orders_daily')
  await expect(full).toContainText('customer', { timeout: 30000 })
  const failed = full.getByRole('button', { name: 'Refresh failed', exact: true })
  for (const [width, watched] of [[1024, full.getByRole('tab', { name: 'Overview', exact: true })], [1200, full.getByRole('heading', { name: 'customer_orders_daily', exact: true })]]) {
    await resizeContent(application, page, width, 700)
    const places = await placesDuring(watched, async () => {
      fake.refuse('customer_orders_daily')
      await full.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect(failed).toBeVisible({ timeout: 20000 })
      expect(await failed.evaluate(chip => [...chip.querySelectorAll('span')].every(words => words.scrollWidth <= words.clientWidth))).toBe(true)
      fake.refuse()
      await full.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect(failed).toHaveCount(0, { timeout: 20000 })
    })
    expect(places).toHaveLength(1)
  }
  await resizeContent(application, page, ...size)
  expect(fake.inserted).toEqual([])
  expect(failures).toEqual([])
  expect(fake.unanswered).toEqual([])
  console.log('BigQuery Explorer checks: a failed refresh of Properties is a chip in a full header, and its tabs and the name stay where they are.')
  console.log('BigQuery Explorer checks: browsing, Columns and STRUCT fields, Preview Rows, a view\'s menu, Script As and Properties.')

  // The connection's index saved its dataset; a second backend start on the same profile loads it before any call. With the
  // dataset's tables.list held, a search already finds the dataset's objects, and both index lines say how old the
  // saved index is while the build checks it. The listing then finds the dataset unchanged: no object's details are read.
  const searchObjects = async () => {
    await page.keyboard.press('F1')
    await page.keyboard.type('search objects')
    await quickInput(page).getByRole('option', { name: /^Object Explorer: Search Objects…/ }).click()
    await expect(objectSearchBox(page)).toBeFocused()
  }
  // The first build ends (the tab's index line stops saying Indexing), then its last save lands: the store's database and its
  // -wal stop changing.
  await searchObjects()
  await expect(objectSearchIndexLines(page).first()).not.toContainText('Indexing', { timeout: 30000 })
  const savedFolder = resolve(profile, 'SearchIndex')
  let lastLook
  await expect.poll(async () => { const now = await databaseLook(savedFolder); const settled = now !== '' && now === lastLook; lastLook = now; return settled }, { timeout: 30000, intervals: [500] }).toBe(true)
  fake.gets.length = 0
  const release = fake.hold()
  // Restart, past the prompt that the connection would close (connectProject answers Don't Save again).
  await application.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false }) })
  expect(await page.evaluate(() => window.varia.restartBackend())).toEqual({ ok: true, value: true })
  await connectProject()
  const checking = /Index saved (just now|\d+ (s|min|h) ago), checking\./
  await explorerSearchBox(page).fill('orders')
  await expect(explorerSearchHits(page).filter({ hasText: 'orders' })).not.toHaveCount(0)
  await expect(explorerSearchIndexLine(page)).toHaveText(checking)
  for (const mode of ['light', 'dark']) {
    await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
    await page.screenshot({ path: resolve('artifacts', 'review-screenshots', 'pr-4', `saved-index-band-${mode}.png`) })
  }
  await searchObjects()
  await objectSearchBox(page).fill('orders')
  await expect(objectSearchHits(page).filter({ hasText: 'orders' })).not.toHaveCount(0)
  await expect(objectSearchIndexLines(page).first()).toHaveText(checking)
  for (const mode of ['light', 'dark']) {
    await page.evaluate(value => window.varia.setThemePreference({ mode: value }), mode)
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.themeType)).toBe(mode)
    await page.screenshot({ path: resolve('artifacts', 'review-screenshots', 'pr-4', `saved-index-tab-${mode}.png`) })
  }
  expect(fake.gets).toEqual([])
  release()
  // Once the build has ended (its details pass included), nothing read any object's details.
  // The line then says how fresh the index is: read from the saved index, and checked by the build's listing.
  await expect(objectSearchIndexLines(page).first()).toHaveText(/^Index: .* · saved .+ ago · checked (just now|\d+ (s|min) ago)$/, { timeout: 30000 })
  await expect(objectSearchHits(page).filter({ hasText: 'orders' })).not.toHaveCount(0)
  expect(fake.gets).toEqual([])
  expect(failures).toEqual([])
  expect(fake.unanswered).toEqual([])
  console.log('BigQuery Explorer checks passed: a second backend start searches the saved index before its dataset is listed again, says its age, and reads no object\'s details again.')

  // Ctrl+N from a BigQuery Search Objects tab starts in the connection's default dataset (never SQL Server's "master")
  // and sends that dataset when the query executes.
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+n' : 'Control+n')
  await expect(page.getByLabel('Query dataset', { exact: true })).toHaveValue(dataset, { timeout: 10000 })
  await expect(queryStatus(page)).toContainText(`Dataset: ${dataset}`)
  await editorTextbox(page).focus()
  await expect(editorTextbox(page)).toBeFocused()
  await page.keyboard.insertText('SELECT * FROM orders')
  await page.keyboard.press('F5')
  await expect(outputStatus(page)).toContainText(/^Completed · /, { timeout: 30000 })
  expect(fake.inserted.at(-1)).toMatchObject({ query: 'SELECT * FROM orders', defaultDataset: { projectId: project, datasetId: dataset } })
  expect(failures).toEqual([])
  expect(fake.unanswered).toEqual([])
  console.log('BigQuery Explorer checks passed: New Query from Search Objects starts in the connection default dataset and sends it on Execute.')
} catch (error) {
  await page.screenshot({ path: resolve('artifacts', 'bigquery-explorer-failure.png') }).catch(() => {})
  console.error('Unanswered fake requests: ' + fake.unanswered.join(', '))
  throw error
} finally {
  clearTimeout(watchdog)
  await application.close().catch(() => {})
  await fake.close().catch(() => {})
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}
