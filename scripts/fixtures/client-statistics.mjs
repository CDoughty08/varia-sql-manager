import { activeDocumentName, closeDocumentButton, documentTab, gridCell, gridPart, localGrid, menuItemNames, outputPane, outputView, queryBarButton, toolbarButton } from './ui.mjs'
import { sizeOutput } from './results-pane.mjs'

/**
 * Exercise the feature through its normal query toolbar and output tab, within the results suite's existing launch. The
 * report is a results grid (LocalGrid, page): it is read as Copy with Headers writes it, through the app's clipboard.
 */
export async function checkClientStatistics(page, expect, run, live, app) {
  const toggle = queryBarButton(page, 'Include Client Statistics')
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await toggle.click()
  await expect(outputView(page, 'Client Statistics')).toHaveCount(0)
  const sql = live ? 'SET NOCOUNT OFF; SELECT n FROM (VALUES(1),(2),(3)) v(n);' : '-- varia-fake: sets=W1*3'
  const show = () => outputView(page, 'Client Statistics').click()
  const table = localGrid(outputPane(page), 'Client statistics comparison')
  const header = name => table.getByRole('columnheader', { name, exact: true })
  const eol = process.platform === 'win32' ? '\r\n' : '\n'
  /** Ctrl+A, Ctrl+Shift+C: the header line, then each measurement's cells by its label (Run, Previous, Change, Average, Definition). */
  const report = async run => {
    await app.evaluate(({ clipboard }) => clipboard.writeText(''))
    await gridCell(table, 0, 0).click()
    await page.keyboard.press('Control+A')
    await page.keyboard.press('Control+Shift+C')
    let text = ''
    await expect.poll(async () => (text = await app.evaluate(({ clipboard }) => clipboard.readText())).split(eol)[0]).toMatch(new RegExp(`^Measurement\\tRun ${run}\\t`))
    const lines = text.split(eol).map(line => line.split('\t'))
    return { header: lines[0], labels: lines.slice(1).map(cells => cells[0]), row: label => lines.find(cells => cells[0] === label)?.slice(1) ?? [] }
  }
  await run(sql); await show()
  await expect(table).toBeVisible()
  await expect(table).toHaveAttribute('aria-label', /^Client statistics comparison, \d+ rows, 6 columns/)
  let copied = await report(1)
  expect(copied.header).toEqual(['Measurement', 'Run 1', 'Previous', 'Change', 'Average (1 runs)', 'Definition'].map(name => live || !name.startsWith('Average') ? name : 'Average (0 runs)'))
  // The rows are an ordered report: the provider's measurements in its order, then the backend's wall time.
  expect(copied.labels[0]).toBe('Bytes sent')
  expect(copied.labels.at(-1)).toBe('Collection wall time (ms)')
  expect(copied.row('Provider processing time (ms)')[0]).toBe('Unavailable')
  if (live) {
    expect(copied.row('Server round trips')[0]).toBe('1')
    expect(copied.row('SELECT rows')[0]).toBe('3')
    expect(Number(copied.row('Bytes received')[0].replaceAll(',', ''))).toBeGreaterThan(0)
  } else expect(copied.row('Bytes sent')).toContain('Unavailable')
  if (!live) {
    // UI-192: Definition leaves no empty space to the right of the grid (stretching via fillColumn on wide displays;
    // extending past the viewport on narrow displays like 1024×768 CI where base column widths exceed the pane),
    // cut text uses ellipsis, and the outer pane does not scroll at default height.
    await expect.poll(async () => {
      const defBox = await header('Definition').boundingBox()
      const gridBox = await table.boundingBox()
      return defBox && gridBox ? (gridBox.x + gridBox.width) - (defBox.x + defBox.width) : Infinity
    }).toBeLessThan(24)
    await expect(gridCell(table, 0, 5)).toHaveCSS('text-overflow', 'ellipsis')
    const outerScrolls = await outputPane(page).getByRole('tabpanel').evaluate(panel => {
      const stats = panel.firstElementChild
      return stats ? stats.scrollHeight > stats.clientHeight + 1 : false
    })
    expect(outerScrolls).toBe(false)
    // At the output's default height only the grid scrolls: the notes line below it is in view.
    const height = (await outputPane(page).boundingBox()).height
    const title = 'Measurement scope, comparison rules and unavailable timings'
    const notes = outputPane(page).getByRole('button', { name: title, exact: true }), scope = page.getByRole('dialog', { name: title, exact: true })
    // And in the shorter pane a small window leaves.
    for (const size of [262, 196]) {
      await sizeOutput(page, size)
      await expect(notes).toBeInViewport({ ratio: 1 })
      // Opened, all of the notes show over the report: the line pressed stays, so a second press there closes them.
      const at = await notes.boundingBox(), press = () => page.mouse.click(at.x + 20, at.y + at.height / 2)
      await press()
      await expect(scope.getByText(/^Microsoft\.Data\.SqlClient measurements for this query connection only/)).toBeInViewport({ ratio: 1 })
      await expect(scope.getByText(/^Server CPU, pure server execution time/)).toBeInViewport({ ratio: 1 })
      expect((await notes.boundingBox()).y).toBe(at.y)
      await press()
      await expect(scope).toHaveCount(0)
    }
    await sizeOutput(page, height)
  }
  // Query Output's menu without sorting (the report keeps its order), and Save Results As for this page.
  await gridCell(table, 1, 1).click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'Query output', exact: true })
  await expect(menu).toBeVisible()
  const items = await menuItemNames(menu)
  for (const item of ['Copy', 'Copy with Headers', 'Select All', 'Save Results As…']) expect(items).toContain(item)
  for (const item of ['Sort Ascending', 'Sort Descending', 'Clear Sort']) expect(items).not.toContain(item)
  await page.keyboard.press('Escape')
  await run(sql); await show()
  await expect(page.getByLabel('Statistics Execution')).toHaveValue(/.+/)
  await expect(header('Previous (run 1)')).toBeVisible({ timeout: 15000 })
  // A stub without optional statistics cannot contribute to the mean.
  await expect(header(`Average (${live ? 2 : 0} runs)`)).toBeVisible()
  copied = await report(2)
  expect(copied.header.slice(1, 5)).toEqual(['Run 2', 'Previous (run 1)', 'Change', `Average (${live ? 2 : 0} runs)`])
  if (live) expect(copied.row('Server round trips')[2]).toBe('0')
  if (!live) {
    // Switching to new results unmounts the report. An older sample keeps its selection across remounts.
    await page.getByLabel('Statistics Execution').selectOption({ index: 0 })
    await expect(header('Run 1')).toBeVisible()
    await gridCell(table, 2, 1).click()
    const kept = await gridCell(table, 2, 1).elementHandle()
    await run(sql); await show()
    await expect(page.getByLabel('Statistics Execution').getByRole('option')).toHaveCount(3)
    await expect(header('Run 1')).toBeVisible()
    expect(await kept.evaluate(element => element.isConnected)).toBe(false)
    await expect(gridCell(table, 2, 1)).toHaveAttribute('aria-selected', 'true')

    // Leave space to scroll even on a large monitor. The selection is above the last row so revealing it alone
    // would not restore the original scroll position.
    const height = (await outputPane(page).boundingBox()).height
    await sizeOutput(page, 400)
    const execution = page.getByLabel('Statistics Execution')
    const choice = await execution.inputValue()
    const scrolled = () => table.locator(gridPart.scroller).evaluate(element => element.scrollTop)
    const selected = gridCell(table, copied.labels.length - 3, 1)
    await gridCell(table, 2, 1).click()
    await page.keyboard.press('ControlOrMeta+ArrowDown')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('ArrowUp')
    await expect(selected).toHaveAttribute('aria-selected', 'true')
    await expect.poll(scrolled).toBeGreaterThan(0)
    const top = await scrolled(), original = await activeDocumentName(page)
    const previous = await table.elementHandle()
    await toolbarButton(page, 'New Query').click()
    await expect(documentTab(page, original)).toHaveAttribute('aria-selected', 'false')
    await expect.poll(() => previous.evaluate(element => element.isConnected)).toBe(false)
    await expect(table).toHaveCount(0)
    await closeDocumentButton(page, await activeDocumentName(page)).click()
    await expect(documentTab(page, original)).toHaveAttribute('aria-selected', 'true')
    await expect(outputView(page, 'Client Statistics')).toHaveAttribute('aria-selected', 'true')
    await expect(execution).toHaveValue(choice)
    await expect(header('Run 1')).toBeVisible()
    await expect.poll(scrolled).toBe(top)
    await expect(selected).toHaveAttribute('aria-selected', 'true')
    await expect(table.locator(gridPart.selectedCell)).toHaveCount(1)
    expect(await previous.evaluate(element => element.isConnected), 'the old statistics grid stayed detached').toBe(false)
    await page.screenshot({ path: 'artifacts/client-statistics-restored.png' })
    await sizeOutput(page, height)
  }
  await page.screenshot({ path: `artifacts/client-statistics-${live ? 'live' : 'fallback'}.png` })
  if (live) {
    await run("SELECT 1; RAISERROR('statistics test',16,1);")
    await show()
    await expect(header('Average (2 runs)')).toBeVisible()
    await run("SELECT 1; WAITFOR DELAY '00:00:05'; SELECT 2;", { running: true })
    await show()
    await expect(toggle).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Reset Statistics', exact: true })).toBeDisabled()
    await queryBarButton(page, 'Cancel').click()
    await expect(page.getByRole('status').filter({ hasText: /^Run 4: canceled/ })).toBeVisible()
    await expect(header('Average (2 runs)')).toBeVisible()
  }
  await page.getByRole('button', { name: 'Reset Statistics', exact: true }).click()
  await expect(table).toHaveCount(0)
  await expect(outputView(page, 'Client Statistics')).toHaveCount(0)
  await expect(outputView(page, /^Results|^Messages/).and(page.getByRole('tab', { selected: true }))).toHaveCount(1)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  console.log(`Client statistics Electron checks passed (${live ? 'SQL Server' : 'optional-summary fallback'}).`)
}
