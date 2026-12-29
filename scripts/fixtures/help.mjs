import { expect } from './smoke.mjs'
import { clickToClose, dialogClosed, dialogWindow, documentTab, helpPage, quickInputBox } from './ui.mjs'

/** Shares the updates suite's isolated app/profile; no extra CI job, server or launch. */
export async function gettingStartedSmoke(page, menu, application) {
  await menu('help.gettingStarted')
  const home = helpPage(page), search = home.getByRole('searchbox', { name: 'Find a guide' })
  await expect(search).toBeFocused()
  await home.screenshot({ path: 'artifacts/getting-started.png' })
  const start = home.getByRole('heading', { level: 1 }), intro = home.getByRole('heading', { level: 2 })
  expect((await intro.boundingBox()).x).toBeCloseTo((await start.boundingBox()).x, 0)
  const cards = home.getByRole('button', { name: /Read guide$/ }), field = await search.boundingBox(), first = await cards.first().boundingBox()
  await search.fill('ssis')
  await expect(cards).toHaveCount(1)
  expect(await search.boundingBox()).toMatchObject({ x: field.x, y: field.y })
  expect((await cards.first().boundingBox()).width).toBeCloseTo(first.width, 0)
  await cards.first().click()
  const ssis = helpPage(page, 'Build and deploy with SSIS Studio')
  const controls = ssis.getByRole('group', { name: 'Sample Data Viewer controls' })
  await expect(controls).not.toContainText(/Detach|Export/)
  const viewer = ssis.getByRole('table', { name: 'Fictional Data Viewer rows' })
  const amounts = viewer.getByRole('columnheader', { name: 'NetAmount' })
  expect(await amounts.evaluate(th => [...th.closest('table').rows].every(row => getComputedStyle(row.cells[th.cellIndex]).textAlign === 'right'))).toBe(true)
  await controls.getByRole('button', { name: 'Next Buffer' }).click()
  await expect(viewer).toContainText('10426')
  for (const title of ['Visual Studio SSDT & runtime', 'Key capabilities']) {
    const card = ssis.getByRole('term').filter({ hasText: title })
    const grid = await card.evaluate(term => {
      const list = term.closest('dl'), style = getComputedStyle(list)
      return { ems: list.clientWidth / parseFloat(style.fontSize), columns: style.gridTemplateColumns.split(' ').length }
    })
    expect(grid.columns).toBe(grid.ems >= 39 ? 2 : 1)
  }
  await ssis.getByRole('button', { name: 'All guides', exact: true }).click()
  await search.fill('no-such-guide')
  await expect(home.getByText('No guides match', { exact: true })).toBeVisible()
  await home.getByRole('button', { name: 'Clear search', exact: true }).click()
  await search.fill('authentication')
  await home.getByRole('button', { name: /Connect to SQL Server/ }).click()
  const connect = helpPage(page, 'Connect to SQL Server')
  await expect(connect.getByRole('button', { name: 'All guides', exact: true })).toBeFocused()
  await connect.getByRole('combobox', { name: 'Sample authentication', exact: true }).selectOption('entraMfa')
  await expect(connect).toContainText('Connecting opens your browser for sign-in.')
  await connect.screenshot({ path: 'artifacts/getting-started-connect.png' })
  await connect.getByRole('button', { name: 'All guides', exact: true }).click()
  await home.getByRole('button', { name: /Run your first query/ }).click()
  const query = helpPage(page, 'Run your first query')
  await query.getByRole('button', { name: 'Select second statement', exact: true }).click()
  await expect(query).toContainText('Only the selected second statement would run: one result set.')
  await query.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Choose what runs', exact: true }).click()
  await query.screenshot({ path: 'artifacts/getting-started-query.png' })
  await query.getByRole('button', { name: 'All guides', exact: true }).click()
  await search.fill('codelens ordinal')
  await home.getByRole('button', { name: /Read query hints and revisit results/ }).click()
  const hints = helpPage(page, 'Read query hints and revisit results')
  await expect(hints.getByRole('button', { name: 'All guides', exact: true })).toBeFocused()
  await expect(hints).toContainText('2 AS shelf')
  await hints.screenshot({ path: 'artifacts/query-hints-guide.png' })
  await hints.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Revisit a completed run', exact: true }).click()
  await expect(hints).toContainText('Neither action reruns SQL.')
  await hints.screenshot({ path: 'artifacts/query-hints-run-guide.png' })
  await hints.getByRole('button', { name: 'All guides', exact: true }).click()
  // The BigQuery guide's windowed-results sample follows Keep results and connects to nothing.
  await search.fill('gcloud')
  await home.getByRole('button', { name: /Connect to BigQuery/ }).click()
  const bigquery = helpPage(page, 'Connect to BigQuery')
  await expect(bigquery.getByRole('button', { name: 'All guides', exact: true })).toBeFocused()
  const sizes = bigquery.getByRole('group', { name: 'Sample result size', exact: true })
  // The sample's other variants keep their room unseen; the status is the one shown.
  await expect(bigquery.getByRole('status')).toContainText('Windowed in BigQuery')
  await sizes.getByRole('button', { name: /^400 million rows/ }).click()
  await expect(bigquery.getByRole('list', { name: 'What a windowed result offers', exact: true })).toContainText('Too large to load into memory')
  await sizes.getByRole('button', { name: /^250,000 rows/ }).click()
  await expect(bigquery.getByRole('status')).toContainText('Kept in memory: every result tool works')
  await bigquery.screenshot({ path: 'artifacts/getting-started-bigquery.png' })
  await bigquery.getByRole('button', { name: 'All guides', exact: true }).click()
  await home.getByRole('button', { name: /Run your first query/ }).click()

  // The reference stays mounted while main pushes an effective keyboard change and then restores it.
  const changed = await page.evaluate(async () => {
    const before = await window.varia.shortcuts.get()
    if (!before.ok) throw new Error(before.error)
    const next = { ...before.value.file, bindings: [
      ...before.value.file.bindings,
      ...['f5', 'mod+enter', 'ctrl+e'].map(key => ({ command: 'query.execute', key, remove: true })),
      { command: 'query.execute', key: 'shift+f9', scope: 'queryEditor' }
    ], gestures: { ...before.value.file.gestures, 'grid.addToSelection': 'off' } }
    const saved = await window.varia.shortcuts.save(next, before.value.revision)
    if (!saved.ok) throw new Error(saved.error)
    return before.value.file
  })
  try {
    await expect(query.getByText('Shift+F9', { exact: true })).toBeVisible()
    await query.getByRole('button', { name: 'All guides', exact: true }).click()
    await home.getByRole('button', { name: /Work with query results/ }).click()
    const results = helpPage(page, 'Work with query results')
    await results.getByRole('button', { name: 'Show Open rows only', exact: true }).click()
    await results.getByRole('button', { name: 'Sort Rank ascending', exact: true }).click()
    await expect(results.getByRole('table', { name: 'Fictional returned rows' }).getByRole('row')).toHaveCount(3)
    await expect(results.getByRole('status')).toContainText('2 of 3 sample rows shown.')
    await expect(results.getByRole('table', { name: 'Fictional returned rows' }).getByRole('cell')).toHaveText(['20', 'Lyra', 'Open', '30', 'Orion', 'Open'])
    await expect(results.getByText('Off', { exact: true })).toBeVisible()
    const saved = await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.copyColumnHeaders': true }))
    if (!saved.ok) throw new Error(saved.error)
    await expect(results).toContainText('Ordinary Copy currently includes column headers.')
    await expect(results).toContainText('Include column headers when copying the results: On')
    for (const mode of ['chars', 'bytes', 'value']) {
      const changed = await page.evaluate(mode => window.varia.updateSettings({ 'queryResults.grid.sortText': mode }), mode)
      if (!changed.ok) throw new Error(changed.error)
      await expect(results.getByRole('table', { name: 'Fictional returned rows' }).getByRole('cell')).toHaveText(['20', 'Lyra', 'Open', '30', 'Orion', 'Open'])
    }
    await results.getByRole('button', { name: 'Open this Options page for Include column headers when copying the results', exact: true }).click()
    // Options opens in a dialog window of its own.
    const optionsWindow = await dialogWindow(application, 'Options')
    const options = optionsWindow.getByRole('dialog', { name: 'Options', exact: true })
    await expect(options).toBeVisible()
    await expect(options.getByRole('switch', { name: 'Include column headers when copying the results', exact: true })).toBeChecked()
    await clickToClose(options.getByRole('button', { name: 'Cancel', exact: true }))
    await dialogClosed(optionsWindow, 'Options')
    await results.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Explore returned rows', exact: true }).click()
    await results.screenshot({ path: 'artifacts/getting-started-results.png' })
    await menu('theme.mode.light')
    await results.screenshot({ path: 'artifacts/getting-started-results-light.png' })
    await menu('theme.mode.dark')
    const main = await application.browserWindow(page), bounds = await main.evaluate(win => win.getBounds())
    try {
      await main.evaluate(win => win.setSize(900, 700, false))
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await expect(results.getByRole('table', { name: 'Fictional returned rows' })).toBeVisible()
      await expect.poll(() => results.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      await results.screenshot({ path: 'artifacts/getting-started-narrow.png' })
      // No guide scrolls sideways in a narrow window, no drawing's label leaves its box, and a guide's sizes go down from its title to its text.
      await results.getByRole('button', { name: 'All guides', exact: true }).click()
      const titles = await home.getByRole('button', { name: /Read guide$/ }).evaluateAll(cards => cards.map(card => card.querySelector('strong').textContent))
      expect(titles.length).toBeGreaterThan(5)
      for (const title of titles) {
        await home.getByRole('button', { name: title }).click()
        const guide = helpPage(page, title), column = guide.getByRole('region', { name: `${title} sections`, exact: true })
        await expect(column.getByRole('heading', { name: 'Continue learning', exact: true })).toBeAttached()
        expect(await column.evaluate(element => [element, ...element.querySelectorAll('figure, figure *')]
          .filter(item => item.clientWidth && (item === element || getComputedStyle(item).overflowX === 'visible') && item.scrollWidth > item.clientWidth + 1)
          .map(item => `${item.className || item.tagName}: ${item.scrollWidth} in ${item.clientWidth}`)), title).toEqual([])
        const size = locator => locator.first().evaluate(element => parseFloat(getComputedStyle(element).fontSize))
        const [heading, section, text] = [await size(guide.getByRole('heading', { level: 1 })), await size(column.getByRole('heading', { level: 2 })), await size(column.locator('p'))]
        expect(heading, title).toBeGreaterThan(section)
        expect(section, title).toBeGreaterThan(text)
        // Trying a sample's options changes neither its height nor the place of its buttons. The compatibility table's filter shortens a list, so it may.
        expect(await column.evaluate(async element => {
          const moved = []
          for (const figure of element.querySelectorAll('figure')) {
            const place = () => JSON.stringify([figure.offsetHeight, ...[...figure.querySelectorAll('button')].map(button => [button.offsetLeft, button.offsetTop - figure.offsetTop])])
            const before = place(), check = async name => {
              await new Promise(requestAnimationFrame)
              if (place() !== before) moved.push(`${name}: ${before} to ${place()}`)
            }
            for (const button of figure.querySelectorAll('button[aria-pressed]')) {
              if (button.parentElement.getAttribute('aria-label')?.startsWith('Filter ')) continue
              const name = button.textContent
              button.click()
              await check(name)
            }
            for (const select of figure.querySelectorAll('select')) for (const option of select.options) {
              select.value = option.value
              select.dispatchEvent(new Event('change', { bubbles: true }))
              await check(option.textContent)
            }
          }
          return moved
        }), title).toEqual([])
        // The summary scrolls with the text, and going to the first section shows it again.
        await column.evaluate(element => { element.scrollTop = element.scrollHeight })
        await guide.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button').first().click()
        await expect.poll(() => column.evaluate(element => element.scrollTop)).toBe(0)
        await guide.getByRole('button', { name: 'All guides', exact: true }).click()
      }
      await home.getByRole('button', { name: /Work with query results/ }).click()
    } finally {
      await main.evaluate((win, previous) => win.setBounds(previous), bounds)
      await page.emulateMedia({ reducedMotion: 'no-preference' })
    }
    await expect(documentTab(page, 'Getting Started')).toHaveCount(1)
    await results.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Know the limits', exact: true }).click()
    await menu('file.new')
    await documentTab(page, 'Getting Started').click()
    await expect(results.getByRole('button', { name: 'All guides', exact: true })).toBeFocused()
    await expect(results.getByRole('navigation', { name: 'Sections', exact: true }).getByRole('button', { name: 'Know the limits', exact: true })).toHaveAttribute('aria-current', 'location')
    await results.getByRole('button', { name: /Keep each query with its output/ }).click()
    const output = helpPage(page, 'Keep each query with its output')
    await expect(output.getByText('F6', { exact: true })).toBeVisible()
    await output.getByRole('navigation', { name: 'Sections', exact: true })
      .getByRole('button', { name: 'Arrange editors and resize output', exact: true }).click()
    await expect(output).toContainText('Toggle Output Position')
    await expect(documentTab(page, 'Getting Started')).toHaveCount(1)
  } finally {
    await page.evaluate(async file => {
      const current = await window.varia.shortcuts.get()
      if (!current.ok) throw new Error(current.error)
      const saved = await window.varia.shortcuts.save(file, current.value.revision)
      if (!saved.ok) throw new Error(saved.error)
      const settings = await window.varia.updateSettings({ 'queryResults.grid.copyColumnHeaders': false, 'queryResults.grid.sortText': 'value' })
      if (!settings.ok) throw new Error(settings.error)
    }, changed)
  }
  await page.keyboard.press('F1')
  await quickInputBox(page).fill('> Getting Started')
  await page.keyboard.press('Enter')
  await expect(search).toBeFocused()
}
