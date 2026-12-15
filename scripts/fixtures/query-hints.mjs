import { expect } from './smoke.mjs'
import { hintBatch, hintInsert, hintJob, hintSamples, scriptJob } from '../../tests/fixtures/backend/query-hints.mjs'
import {
  clickToClose, dialogClosed, dialogWindow, editorHover, editorLines, editorSurface, editorTextbox, editorWordPoint, openMenus,
  gridCell, hideOutput, outputPane, resultGrid, resultTab,
  queryHintActions, queryHintHistory, queryHintPlanHistory, queryHintJobDetails, queryHintLabels, queryHintMenuItem, queryHintOptions, queryHintOverflow,
  quickInput, quickInputActive, quickInputBox, quickInputRows
} from './ui.mjs'

const snapshot = page => page.evaluate(() => window.__variaQueryHints.snapshot())
const mount = (page, items, options) => page.evaluate(({ items, options }) => window.__variaQueryHints.mount(items, options), { items, options })
const dispose = page => page.evaluate(() => window.__variaQueryHints.dispose())
const anchor = (line, column, label) => ({ line, column, label, evidence: 'Indexed column', projection: 1 })

/** Inspect the painted glyph position, excluding padding used to align short expressions. */
async function positions(labels) {
  return labels.evaluateAll(nodes => nodes.map(node => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const start = text.data.indexOf('[')
      if (start === -1) continue
      const range = document.createRange()
      range.setStart(text, start)
      range.setEnd(text, start + 1)
      return range.getBoundingClientRect().left
    }
    return null
  }))
}

async function pasteScript(page, mod, application, sql) {
  // Paste to preserve the fixture's exact columns. Simulated multiline typing invokes auto-indent.
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+A`)
  await application.evaluate(({ clipboard }, text) => clipboard.writeText(text), sql)
  await page.keyboard.press(`${mod}+V`)
  await expect.poll(async () => (await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(sql)
}

export async function checkQueryHintEditor(page, mod, application) {
  const sql = 'SELECT\n    a,\n    customer_name,  -- billing contact\n    total\nFROM dbo.Invoices'
  await pasteScript(page, mod, application, sql)
  await application.evaluate(({ clipboard }) => clipboard.writeText('before copying'))
  await page.keyboard.press('Escape')
  const labels = queryHintLabels(page)
  const original = await snapshot(page)
  expect(original.text.replaceAll('\r\n', '\n')).toBe(sql)
  const items = [anchor(2, 6, 'tinyint'), anchor(3, 18, 'varchar(64)'), anchor(4, 10, 'decimal(12,2)')]
  const action = { line: 1, column: 1, statement: true, label: 'View results', evidence: 'Retained result' }
  expect(await mount(page, [...items, action], { align: true })).toBe(true)
  await expect(labels).toHaveCount(3)
  await expect(queryHintActions(page).filter({ hasText: 'View results' })).toBeVisible()
  await expect(editorLines(page).nth(2)).toHaveText(/customer_name,\s*\[varchar\(64\)\]\s*--\s+billing\s+contact/)
  await expect.poll(async () => {
    const xs = await positions(labels)
    return xs.length === 3 && xs.every(x => x !== null) && Math.max(...xs) - Math.min(...xs) <= 2
  }).toBe(true)
  const { text, version, selections, scrollLeft, scrollTop } = original
  expect(await snapshot(page)).toMatchObject({ text, version, selections, scrollLeft, scrollTop })
  const box = await editorSurface(page).boundingBox()
  await page.screenshot({
    path: 'artifacts/query-hints-aligned.png',
    clip: { ...box, width: Math.min(box.width, 600), height: Math.min(box.height, 140) }
  })

  expect(await page.evaluate(() => window.__variaQueryHints.inspect())).toBe(true)
  await expect(quickInputBox(page)).toBeFocused()
  await expect(quickInputRows(page).filter({ hasText: 'varchar(64)' })).toContainText('Indexed column')
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  expect(await snapshot(page)).toMatchObject({ text, version, selections, scrollLeft, scrollTop })

  expect(await mount(page, [...items, action, { ...action, label: 'View history' }], { align: false, actionCap: 1 })).toBe(true)
  await expect(queryHintOverflow(page)).toBeVisible()
  await expect.poll(async () => {
    const xs = await positions(labels)
    return xs.length === 3 && xs.every(x => x !== null) && xs[1] - xs[0] > 20
  }).toBe(true)
  // Copy exactly the selected SQL. Pasting into the same editor also exercises synchronous invalidation.
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+A`)
  await page.keyboard.press(`${mod}+C`)
  await page.keyboard.insertText('SELECT 0')
  await expect(labels).toHaveCount(0)
  await expect(queryHintActions(page)).toHaveCount(0)
  await page.keyboard.press(`${mod}+A`)
  await page.keyboard.press(`${mod}+V`)
  await expect.poll(async () => (await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(sql)
  await dispose(page)
  console.log('Query hints preserve SQL, selection and scroll and support aligned and compact layouts, inspection and overflow.')
}

export async function checkQueryHintHover(page, languageCalls) {
  const word = await editorWordPoint(page, 'Customer')
  expect(await mount(page, [anchor(1, 9, 'varchar(64)')])).toBe(true)
  const label = queryHintLabels(page)
  await expect(label).toBeVisible()
  const point = await editorWordPoint(page, 'varchar')
  const widget = editorHover(page, 'Customer table (fake language service).')
  const calls = async () => (await languageCalls('language.hover')).length
  // Cross the adjacent identifier before its delayed hover opens. The pointer then rests on the hint
  // through a complete Monaco hover delay. Neither SQL nor a previously scheduled hover should win.
  const { hoverDelay } = await snapshot(page)
  const before = await calls()
  await page.mouse.move(word.x, word.y)
  await page.mouse.move(point.x, point.y)
  await expect(label).toHaveAttribute('title', /Indexed column/)
  await page.evaluate(delay => new Promise(resolve => setTimeout(resolve, delay * 2)), hoverDelay)
  await expect(widget).toBeHidden()
  expect(await calls()).toBe(before)
  await page.mouse.move(word.x, word.y)
  await expect(widget).toBeVisible()
  await page.mouse.move(point.x, point.y)
  await expect(widget).toBeHidden()
  await page.mouse.move(0, 0)
  await dispose(page)
}

export async function checkQueryHintIsolation(page, owner, sibling, setText) {
  await setText(page, owner, 'SELECT 42')
  await page.keyboard.press('Escape')
  expect(await mount(page, [anchor(1, 10, 'int')])).toBe(true)
  await expect(queryHintLabels(owner)).toHaveCount(1)
  await expect(queryHintLabels(sibling)).toHaveCount(0)
  await editorTextbox(sibling).focus()
  await expect(queryHintLabels(sibling)).toHaveCount(0)
  await dispose(page)
  await expect(queryHintLabels(owner)).toHaveCount(0)
  await editorTextbox(owner).focus()
}

const imagePath = name => 'artifacts/query-hints-' + name + '.png'
const labels = page => queryHintLabels(page)
const option = (page, label) => quickInputRows(page).filter({ hasText: label })

async function captureEditor(page, name) {
  const box = await editorSurface(page).boundingBox()
  await page.screenshot({ path: imagePath(name), clip: { ...box, width: Math.min(box.width, 720), height: Math.min(box.height, 170) } })
}

async function settings(page, values) {
  const patch = Object.fromEntries(Object.entries(values).map(([key, value]) => ['textEditor.queryHints.' + key, value]))
  expect(await page.evaluate(change => window.varia.updateSettings(change), patch)).toMatchObject({ ok: true })
}

const activity = async languageCalls => Promise.all(['query.execute', 'query.executeMulti', 'language.hydrate', 'bigquery.dryRun']
  .map(async method => (await languageCalls(method)).length))

async function palette(page, title) {
  await editorTextbox(page).focus()
  await page.keyboard.press('F1')
  await expect(quickInputBox(page)).toBeFocused()
  await page.keyboard.type(title.replace('…', ''))
  await expect(quickInputActive(page)).toContainText(title)
  await page.keyboard.press('Enter')
}

async function checkMenu(page) {
  if (process.platform === 'darwin') return
  await editorTextbox(page).focus()
  await page.keyboard.press('Shift+F10')
  await queryHintMenuItem(page, 'Query Hints').click()
  await expect(queryHintMenuItem(page, 'Configure This Hint…')).toBeVisible()
  const clip = await openMenus(page).evaluateAll(menus => {
    const boxes = menus.map(menu => menu.getBoundingClientRect())
    const x = Math.min(...boxes.map(box => box.left)), y = Math.min(...boxes.map(box => box.top))
    return { x, y, width: Math.max(...boxes.map(box => box.right)) - x, height: Math.max(...boxes.map(box => box.bottom)) - y }
  })
  await page.screenshot({ path: imagePath('context-menu'), clip })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(openMenus(page)).toHaveCount(0)
}

async function configure(page, application, failures) {
  await palette(page, 'Configure Query Hint…')
  await option(page, 'Output type').click()
  const view = await dialogWindow(application, 'Options')
  if (view !== page) view.on('pageerror', error => failures.push(error.message))
  const ui = queryHintOptions(view)
  const capture = name => ui.dialog.screenshot({ path: imagePath('options-' + name) })
  const move = async (id, name) => {
    await ui.page(id).click()
    await expect(ui.heading).toContainText(name)
  }
  await expect(ui.heading).toContainText('Inline')
  const mode = ui.control('outputType.mode')
  await expect(mode).toHaveValue('inherit')
  await mode.selectOption('always')
  await expect(mode).toHaveAttribute('aria-description', /SQL Server · Always \(inline setting\)/)
  await capture('inline')
  await ui.button('Reset Output type including provider overrides').click()
  await expect(mode).toHaveValue('inherit')
  const states = ui.control('nullability.states')
  await states.selectOption('both')
  await expect(states).toHaveValue('both')
  await states.focus()
  await capture('nullability')
  await states.selectOption('nullable')
  await ui.control('ordinal.expression').selectOption('expression')
  await expect(ui.control('ordinal.maxLength')).toBeEnabled()
  await ui.control('ordinal.maxLength').focus()
  await capture('ordinal')
  await ui.control('ordinal.expression').selectOption('alias')

  await move('statement', 'Statements')
  const wholeRun = ui.control('viewHistory.includeBatch')
  await wholeRun.check()
  await expect(wholeRun).toBeChecked()
  await capture('history-batch')
  await wholeRun.uncheck()
  const planKind = ui.control('viewPlan.kind')
  await planKind.selectOption('actual')
  await expect(planKind).toHaveValue('actual')
  await planKind.focus()
  await capture('plan-kind')
  await planKind.selectOption('both')
  const children = ui.control('viewJob.children')
  await children.uncheck()
  await expect(children).not.toBeChecked()
  await capture('job-children')
  await children.check()

  await move('appearance', 'Appearance')
  await ui.control('appearance.align').check()
  await expect(ui.control('appearance.maxGap')).toBeEnabled()
  await ui.control('appearance.labels').fill('1')
  await expect(ui.control('appearance.opacity')).toHaveAttribute('min', '70')
  await capture('appearance')

  await move('sqlserver', 'SQL Server overrides')
  await ui.control('outputType.sqlserver.mode').selectOption('always')
  await expect(ui.control('outputType.sqlserver.mode')).toHaveAttribute('aria-description', /Always \(provider override\)/)
  await capture('sqlserver')
  await ui.control('outputType.sqlserver.mode').selectOption('inherit')
  const planOverride = ui.control('viewPlan.sqlserver.mode')
  await planOverride.selectOption('always')
  await expect(planOverride).toHaveAttribute('aria-description', /Always \(provider override\)/)
  await planOverride.focus()
  await capture('plan-sqlserver')
  await planOverride.selectOption('inherit')
  await move('bigquery', 'BigQuery overrides')
  await ui.control('outputType.bigquery.mode').selectOption('always')
  await capture('bigquery')

  await move('general', 'General')
  await ui.control('hold').selectOption('ctrlAlt')
  await ui.control('maxItems').fill('1500')
  await capture('general')
  await ui.preset.selectOption('exploreSchema')
  await expect(ui.preview).toContainText('Current statement')
  await ui.preview.scrollIntoViewIfNeeded()
  await capture('preset-preview')
  await ui.button('Use preset').click()
  await expect(ui.button('Undo preset')).toBeEnabled()
  await ui.button('Undo preset').click()
  await expect(ui.preview).toContainText('Current statement')
  await ui.preset.selectOption('quiet')
  await expect(ui.preview).toContainText('On demand')
  await ui.button('Use preset').click()
  await ui.search.fill('CodeLens')
  await expect(ui.heading).toContainText('Search')
  await capture('search')
  await ui.search.fill('')
  await ui.modified.click()
  await expect(ui.control('outputType.mode')).toHaveValue('onDemand')
  await capture('modified')
  await ui.modified.click()
  await move('general', 'General')

  // Race a real write in the owning window against this draft. Preserve the other unsaved changes.
  await settings(page, { maxItems: 1600 })
  await ui.button('Apply').click()
  await expect(ui.conflict).toContainText('Maximum items to display')
  await capture('conflict')
  await ui.button('Use saved values').click()
  await expect(ui.control('maxItems')).toHaveValue('1600')
  await clickToClose(ui.button('OK'))
  await dialogClosed(view, 'Options')
  await page.bringToFront()
  await editorTextbox(page).focus()
}

async function checkRunHints(page, mod, application, languageCalls, provider) {
  const big = provider === 'bigquery', original = hintSamples[provider]
  const actions = queryHintActions(page)
  const shows = text => actions.filter({ hasText: text })
  const runs = async () => (await languageCalls('query.execute')).length
  const before = await runs(), jobs = (await languageCalls('bigquery.jobs.get')).length
  const execute = async () => {
    await editorTextbox(page).focus()
    await page.keyboard.press('Escape')
    await page.keyboard.press('F5')
  }
  const hide = async () => {
    await hideOutput(page).click()
    await expect(outputPane(page)).toBeHidden()
  }
  const modes = {
    'lastRun.mode': 'always', 'duration.mode': 'always', 'rowCount.mode': 'always',
    'viewResults.mode': 'always', 'viewJob.mode': 'always', 'appearance.actionCap': 8,
    'viewHistory.mode': 'always', 'viewPlan.mode': 'always'
  }
  const recording = async enabled => expect(await page.evaluate(value =>
    window.varia.updateSettings({ 'environment.queryHistory.enabled': value }), enabled)).toMatchObject({ ok: true })
  // This smoke owns a disposable profile and uses only the synthetic SQL samples.
  const closeTab = () => page.keyboard.press(mod === 'Meta' ? 'Meta+W' : 'Control+F4')
  const openHistory = async (label, sql, name) => {
    await shows(label).click()
    const history = queryHintHistory(page)
    await expect(history.getByRole('button', { name: 'Show all entries' })).toBeVisible()
    const selected = history.getByRole('option', { selected: true })
    await expect(selected).toHaveCount(1)
    await expect(selected).toContainText(sql.replace(/\s+/g, ' '))
    await page.screenshot({ path: imagePath(provider + '-' + name) })
    await closeTab()
    await expect(history).toBeHidden()
    await recording(null)
    await expect(shows('View in history')).toHaveCount(0)
  }
  const openPlan = async kind => {
    const link = shows('View ' + kind + ' plan')
    await expect(link).toBeVisible()
    await captureEditor(page, 'sqlserver-' + kind + '-link')
    await link.click()
    const plans = queryHintPlanHistory(page)
    await expect(plans.getByRole('combobox', { name: 'Retained plan', exact: true })).toBeVisible()
    await expect(plans).toContainText(kind === 'estimated' ? 'Estimated plan request' : 'Completed Extended Events capture')
    await page.screenshot({ path: imagePath('sqlserver-' + kind + '-plan') })
    await closeTab()
    await expect(plans).toBeHidden()
    await expect(link).toBeVisible()
  }
  await recording(true)
  await settings(page, { enabled: true, resultSchema: true, ...modes })
  await expect(labels(page).first()).toBeVisible()
  await expect(actions).toHaveCount(0)
  expect(await runs()).toBe(before)
  if (!big) await palette(page, 'Include Actual Execution Plan')
  await execute()
  await expect(resultGrid(page)).toBeVisible()
  await expect(shows('Ran just now')).toBeVisible()
  await expect(shows('42 ms')).toBeVisible()
  await expect(shows('1 row returned')).toBeVisible()
  await expect(shows('View results')).toBeVisible()
  if (big) await expect(shows('View job')).toBeVisible()
  expect((await languageCalls('query.execute')).at(-1).params.runHints).toMatchObject({ schema: true })
  await hide()
  await expect(shows('View in history')).toBeVisible()
  await captureEditor(page, provider + '-last-run')
  await openHistory('View in history', original, 'history')
  if (!big) {
    await openPlan('actual')
    await palette(page, 'Include Actual Execution Plan')
  }
  await palette(page, 'Inspect Query Hints')
  await expect(option(page, big ? 'STRING' : 'varchar(96)')).toContainText('Execution result')
  await quickInput(page).screenshot({ path: imagePath(provider + '-observed') })
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  await shows('View results').click()
  await expect(resultGrid(page)).toBeVisible()
  await page.screenshot({ path: imagePath(provider + '-view-results') })
  await hide()
  expect(await languageCalls('bigquery.jobs.get')).toHaveLength(jobs)
  if (big) {
    await shows('View job').click()
    await expect(queryHintJobDetails(page)).toContainText(hintJob.jobId)
    await expect(queryHintJobDetails(page)).toContainText('orders')
    await page.screenshot({ path: imagePath('bigquery-view-job') })
    const lookups = (await languageCalls('bigquery.jobs.get')).slice(jobs)
    expect(lookups).toHaveLength(1)
    expect(lookups[0].params).toMatchObject({ jobId: hintJob.jobId, location: hintJob.location })
    await page.keyboard.press(mod === 'Meta' ? 'Meta+W' : 'Control+F4')
    await expect(queryHintJobDetails(page)).toBeHidden()
    await expect(shows('View results')).toBeVisible()
  }
  // Revoking just the schema permission must not discard independent run facts or resurrect metadata.
  await settings(page, { resultSchema: false })
  if (!big) await expect(labels(page).filter({ hasText: 'varchar(64)' })).toBeVisible()
  await expect(shows('View results')).toBeVisible()
  await settings(page, { resultSchema: true })
  if (!big) await expect(labels(page).filter({ hasText: 'varchar(64)' })).toBeVisible()
  await pasteScript(page, mod, application, original + ' ')
  await expect(actions).toHaveCount(0)
  await pasteScript(page, mod, application, original)
  await expect(labels(page).first()).toBeVisible()
  await expect(actions).toHaveCount(0)
  expect(await runs()).toBe(before + 1)

  if (!big) {
    await pasteScript(page, mod, application, hintInsert)
    await execute()
    await expect(shows('1 row affected')).toBeVisible()
    await expect(shows('View results')).toHaveCount(0)
    await expect(shows('42 ms')).toBeVisible()
    await hide()
    await captureEditor(page, 'sqlserver-affected')
    await pasteScript(page, mod, application, original)
    const estimates = (await languageCalls('plans.estimate')).length
    await palette(page, 'Display Estimated Execution Plan')
    await expect(shows('View estimated plan')).toBeVisible()
    await expect(shows('Ran just now')).toHaveCount(0)
    await expect(shows('View actual plan')).toHaveCount(0)
    expect((await languageCalls('plans.estimate')).at(-1).params.observeScope).toBe(true)
    await openPlan('estimated')
    expect(await languageCalls('plans.estimate')).toHaveLength(estimates + 1)
    if (await outputPane(page).isVisible()) await hide()
  }
  const batch = { 'duration.includeBatch': true, 'viewResults.includeBatch': true, 'viewHistory.includeBatch': true, 'viewJob.children': false }
  await recording(true)
  await settings(page, batch)
  await pasteScript(page, mod, application, hintBatch[provider])
  await execute()
  const group = big ? 'Script' : 'Batch'
  await expect(shows(group + ' · 63 ms')).toBeVisible()
  await expect(shows('Result 1 · View results')).toBeVisible()
  await expect(shows('Result 2 · View results')).toBeVisible()
  await expect(shows('Ran just now')).toHaveCount(0)
  await hide()
  if (big) {
    await expect(shows('Script · View job')).toBeVisible()
    await expect(shows('Result 2 · View job')).toHaveCount(0)
    await settings(page, { 'viewJob.children': true })
    await expect(shows('Result 2 · View job')).toBeVisible()
  }
  const historyLink = group + ' · View in history'
  await expect(shows(historyLink)).toBeVisible()
  await captureEditor(page, provider + '-batch')
  await openHistory(historyLink, hintBatch[provider], 'batch-history')
  await shows(group + ' · View results (2)').click()
  await expect(quickInputRows(page)).toHaveCount(2)
  await quickInput(page).screenshot({ path: imagePath(provider + '-batch-grids') })
  await option(page, 'Result 1').click()
  await expect(resultTab(page, 'Result 1')).toHaveAttribute('aria-selected', 'true')
  await expect(gridCell(resultGrid(page, 'Result 1'), 0, 0)).toHaveText('10')
  await hide()
  await shows('Result 2 · View results').click()
  await expect(resultTab(page, 'Result 2')).toHaveAttribute('aria-selected', 'true')
  await expect(gridCell(resultGrid(page, 'Result 2'), 0, 0)).toHaveText('20')
  await page.screenshot({ path: imagePath(provider + '-result-2') })
  await hide()
  if (big) {
    expect(await languageCalls('bigquery.jobs.get')).toHaveLength(jobs + 1)
    await shows('Result 2 · View job').click()
    await expect(queryHintJobDetails(page)).toContainText(scriptJob.jobId + '_2')
    await expect(queryHintJobDetails(page)).toContainText('returns')
    await page.screenshot({ path: imagePath('bigquery-child-job') })
    expect((await languageCalls('bigquery.jobs.get')).at(-1).params).toMatchObject({ jobId: scriptJob.jobId + '_2', location: 'US' })
    await page.keyboard.press(mod === 'Meta' ? 'Meta+W' : 'Control+F4')
    await expect(queryHintJobDetails(page)).toBeHidden()
  }
  await settings(page, { enabled: false, resultSchema: null, ...Object.fromEntries(Object.keys({ ...modes, ...batch }).map(key => [key, null])) })
  await expect(actions).toHaveCount(0)
  await expect(labels(page)).toHaveCount(0)
  await pasteScript(page, mod, application, original)
  expect(await runs()).toBe(before + (big ? 2 : 3))
  console.log('Query hints: ' + provider + ' execution metadata, timing, rows, navigation and invalidation passed.')
}

/** Use only Varia's normal commands, settings and model. No proof labels are mounted in the activated checks. */
export async function checkSqlServerHints(page, mod, application, languageCalls, connectionId, failures) {
  const requests = () => languageCalls('language.queryHints')
  const before = await activity(languageCalls)
  await pasteScript(page, mod, application, hintSamples.sqlserver)
  await page.keyboard.press('Escape')
  expect(await requests()).toHaveLength(0)
  await settings(page, { enabled: true, defaultMode: 'off', typingPause: 100 })
  await checkMenu(page)
  await palette(page, 'Set Query Hint Visibility for This Tab…')
  await expect(option(page, 'Output type')).toBeVisible()
  await quickInput(page).screenshot({ path: imagePath('kinds') })
  await option(page, 'Output type').click()
  await expect(option(page, 'Always')).toBeVisible()
  await quickInput(page).screenshot({ path: imagePath('tab-visibility') })
  // The startup and test-only UI ran disabled, then the entire picker flow ran with every family Off.
  expect(await requests()).toHaveLength(0)
  await expect(labels(page)).toHaveCount(0)
  await option(page, 'Always').click()
  await expect(labels(page)).toHaveText(['[tinyint]', '[varchar(64)]'])
  await expect(editorLines(page).nth(1)).toHaveText(/a,\s+\[tinyint\]/)
  await expect(editorLines(page).nth(2)).toHaveText(/b\s+\[varchar\(64\)\]/)
  expect((await requests()).at(-1).params).toMatchObject({ families: ['outputType'], context: { providerId: 'sqlserver', connectionId, database: 'AppData' } })
  await captureEditor(page, 'output-types')
  await palette(page, 'Inspect Query Hints')
  await expect(quickInputBox(page)).toBeFocused()
  await expect(option(page, 'varchar(64)')).toContainText('Indexed column')
  await quickInput(page).screenshot({ path: imagePath('inspect') })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await snapshot(page)).selections[0]).toMatchObject({ positionLineNumber: 3, positionColumn: 6 })
  await palette(page, 'Hide This Kind of Query Hint…')
  await expect(option(page, 'Output type')).toBeVisible()
  await quickInput(page).screenshot({ path: imagePath('hide') })
  await option(page, 'Output type').click()
  await expect(labels(page)).toHaveCount(0)
  await palette(page, 'Restore Query Hint Defaults for This Tab')
  await expect(quickInput(page)).toBeHidden()
  const idle = (await requests()).length
  try {
    await configure(page, application, failures)
  } catch (error) {
    for (const window of application.windows()) {
      const ui = queryHintOptions(window)
      if (!await ui.dialog.isVisible().catch(() => false)) continue
      await ui.dialog.screenshot({ path: imagePath('options-failure') }).catch(() => {})
      if (await ui.button('Cancel').isVisible()) await clickToClose(ui.button('Cancel')).catch(() => {})
      if (!window.isClosed() && await ui.button('Discard Changes').isVisible().catch(() => false))
        await clickToClose(ui.button('Discard Changes')).catch(() => {})
    }
    throw error
  }
  await expect(labels(page)).toHaveCount(0)
  expect(await requests()).toHaveLength(idle)

  // The Quiet preset waits for the configured chord. Release and Escape both retire the transient view.
  await page.keyboard.down('Control')
  try {
    await page.keyboard.down('Alt')
    await expect(labels(page)).toHaveText(['[tinyint]', '[varchar(64)]', '[b]'])
    await expect(queryHintOverflow(page)).toHaveText('+1')
    await captureEditor(page, 'overflow')
  } finally {
    await page.keyboard.up('Alt')
    await page.keyboard.up('Control')
  }
  await expect(labels(page)).toHaveCount(0)
  await palette(page, 'Show Query Hints Now')
  await expect(queryHintOverflow(page)).toBeVisible()
  await palette(page, 'Inspect Query Hints')
  await expect(quickInputRows(page)).toHaveCount(4)
  await expect(option(page, 'varchar(64)')).toContainText('Indexed column')
  await quickInput(page).screenshot({ path: imagePath('quiet-inspect') })
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  await expect(queryHintOverflow(page)).toBeVisible()
  await palette(page, 'Show Query Hints Now')
  await expect(labels(page)).toHaveCount(0)
  await palette(page, 'Show Query Hints Now')
  await queryHintOverflow(page).click()
  await expect(quickInputRows(page)).toHaveCount(1)
  await expect(quickInputRows(page)).toContainText('nullable')
  await quickInput(page).screenshot({ path: imagePath('overflow-inspect') })
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(labels(page)).toHaveCount(0)

  await settings(page, {
    defaultMode: 'always', 'outputType.mode': null, 'nullability.mode': null, 'ordinal.mode': null, 'appearance.labels': null
  })
  const complete = ['[tinyint]', '[varchar(64)]', '[nullable]', '[b]']
  await expect(labels(page)).toHaveText(complete)
  await captureEditor(page, 'sqlserver')
  const analyzed = (await requests()).length
  await settings(page, { 'appearance.brackets': false, 'outputType.casing': 'upper', 'nullability.style': 'symbol' })
  await expect(labels(page)).toHaveText(['TINYINT', 'VARCHAR(64)', '?', 'b'])
  await captureEditor(page, 'compact')
  await settings(page, { 'appearance.brackets': null, 'outputType.casing': null, 'nullability.style': null })
  await expect(labels(page)).toHaveText(complete)
  // Smart tracks the column at the caret. A selection filter applies even during temporary reveal.
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+Home`)
  await settings(page, { defaultMode: 'smart' })
  await expect(labels(page)).toHaveText(['[b]'])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.press('ArrowLeft')
  await expect(labels(page)).toHaveText(['[tinyint]', '[b]'])
  await captureEditor(page, 'smart')
  await settings(page, { 'outputType.scope': 'selection', 'nullability.scope': 'selection', 'ordinal.scope': 'selection' })
  await expect(labels(page)).toHaveCount(0)
  await page.keyboard.press('Shift+ArrowLeft')
  await expect(labels(page)).toHaveText(['[tinyint]'])
  await palette(page, 'Show Query Hints Now')
  await expect(labels(page)).toHaveText(['[tinyint]'])
  await captureEditor(page, 'selection')
  await page.keyboard.press('Escape')
  await page.keyboard.press('ArrowLeft')
  await expect(labels(page)).toHaveCount(0)
  await settings(page, { defaultMode: 'statement', 'outputType.scope': null, 'nullability.scope': null, 'ordinal.scope': null })
  await expect(labels(page)).toHaveText(complete)
  expect(await requests()).toHaveLength(analyzed)
  await palette(page, 'Toggle Query Hints for This Tab')
  await expect(labels(page)).toHaveCount(0)
  await palette(page, 'Toggle Query Hints for This Tab')
  await expect(labels(page)).toHaveText(complete)
  await settings(page, { enabled: false })
  await expect(labels(page)).toHaveCount(0)
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(hintSamples.sqlserver)
  expect(await activity(languageCalls)).toEqual(before)
  await checkRunHints(page, mod, application, languageCalls, 'sqlserver')
  console.log('Query hints: SQL Server types, keyboard inspection, visibility, presets, conflicts, hold and overflow passed.')
}

export async function checkBigQueryHints(page, mod, application, languageCalls, connectionId) {
  // Isolate hints from the existing independent dry-run diagnostics feature.
  expect(await page.evaluate(() => window.varia.updateSettings({ 'textEditor.googleSql.dryRunDiagnostics': false }))).toMatchObject({ ok: true })
  const before = await activity(languageCalls)
  const disabled = (await languageCalls('language.queryHints')).length
  await pasteScript(page, mod, application, hintSamples.bigquery)
  await page.keyboard.press('Escape')
  // Keep global types disabled. The saved BigQuery override must survive the restart.
  await settings(page, { enabled: true, 'outputType.mode': 'off', 'nullability.mode': 'off' })
  await expect(labels(page)).toHaveText(['[INT64]', '[STRING]', '[customer]'])
  await captureEditor(page, 'bigquery')
  const calls = (await languageCalls('language.queryHints')).slice(disabled)
  expect(calls.at(-1).params).toMatchObject({ families: ['ordinal', 'outputType'], context: { providerId: 'bigquery', connectionId } })
  expect(calls.every(call => call.params.context.providerId === 'bigquery')).toBe(true)
  await settings(page, { enabled: false })
  await expect(labels(page)).toHaveCount(0)
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(hintSamples.bigquery)
  expect(await activity(languageCalls)).toEqual(before)
  await checkRunHints(page, mod, application, languageCalls, 'bigquery')
  expect(await page.evaluate(() => window.varia.updateSettings({ 'textEditor.googleSql.dryRunDiagnostics': null }))).toMatchObject({ ok: true })
  console.log('Query hints: the saved BigQuery override and GoogleSQL ordinals work in a second session.')
}
