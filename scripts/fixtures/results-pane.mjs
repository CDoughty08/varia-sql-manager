// Shared by the results smoke suites and grid-bench.mjs.
import { expect } from './smoke.mjs'
import { activeDocument, documentTabId, dockPopoutBack, editorTextbox, gridCell, messages, messagesStrip, movePane, outputPane, part, popoutTab, resultGrid } from './ui.mjs'

/** Exercise a real editor-to-output focus transfer after a run with both rows and a readable message. */
export async function checkResultsPopout(application, page, failures, checkContexts) {
  const documentId = await documentTabId(activeDocument(page))
  const results = target => outputPane(target, { panel: 'results', documentId })
  await page.keyboard.press('F5')
  await expect(gridCell(resultGrid(results(page)), 0, 0)).toBeVisible({ timeout: 30000 })
  const [popout] = await Promise.all([application.waitForEvent('window', { timeout: 30000 }), movePane(page, 'results', 'window')])
  popout.on('pageerror', error => failures.push(error.message))
  await popout.bringToFront()
  await expect(popoutTab(popout, 'results')).toHaveAttribute('aria-selected', 'true')
  expect(await popout.evaluate(() => typeof window.varia)).toBe('undefined')
  const output = results(popout), grid = resultGrid(output)
  await gridCell(grid, 0, 0).click()
  await expect(grid).toBeFocused()
  const strip = messagesStrip(output)
  if (await strip.getAttribute('aria-expanded') === 'false') await strip.click()
  const viewer = messages(output).getByRole('textbox')
  await viewer.focus()
  await expect(viewer).toBeFocused()
  await expect(editorTextbox(popout)).toHaveCount(0)
  await checkContexts()
  await popout.bringToFront()
  // With the Messages editor still open, docking must give Monaco a container from the main window.
  await expect(viewer).toBeVisible()
  await dockPopoutBack(popout)
  await expect.poll(() => popout.isClosed()).toBe(true)
  await page.bringToFront()
  await expect(gridCell(resultGrid(results(page)), 0, 0)).toBeVisible()
  await expect(messages(results(page)).getByRole('textbox')).toBeVisible()
  await checkContexts()
}

/** Grow a docked output by a signed distance. Accept a window or a specific outputPane locator. */
export async function resizeOutputBy(scope, pixels) {
  await dragOutput(scope, ({ y }) => y - pixels)
}

async function dragOutput(scope, destination) {
  const output = outputPane(scope), page = output.page()
  // The content lives in an overlay. Its dock tab still belongs to the group, even when hidden.
  // Hit-test that group's top edge so a neighboring split can never supply the sash.
  let sash
  await expect.poll(async () => {
    sash = await output.evaluate((pane, selector) => {
      const doc = pane.ownerDocument
      const group = doc.querySelector(`[data-pane-tab="${pane.dataset.outputPanel}"][data-pane-workspace="sql"]`)?.closest('.dv-groupview')
      if (!group) return
      const box = group.getBoundingClientRect(), x = box.x + box.width / 2
      const hit = doc.elementFromPoint(x, box.top)?.closest(selector)
      if (hit) return { x, y: box.top, top: hit.getBoundingClientRect().top }
    }, part.outputSash)
    return sash
  }, { message: 'The dock sash above the output should be available' }).toBeDefined()
  const { x, y } = sash, to = destination(sash)
  if (to === y) return
  await page.mouse.move(x, y)
  await page.mouse.down()
  // Dockview measures the drag from the first movement.
  try {
    await page.mouse.move(x + 1, y)
    await page.mouse.move(x, to, { steps: 5 })
  } finally { await page.mouse.up() }
}

/** Gives the output pane most of the window by dragging the sash above it up: the editor keeps a few lines. */
export async function enlargeOutput(scope) {
  // Keep the benchmark viewport identical to the original drag, measured from the sash's top edge.
  await dragOutput(scope, ({ y, top }) => Math.min(y, Math.max(150, top - 300)))
}

/**
 * Makes the results stack `height` pixels tall by dragging the sash above the output pane, the editor taking the rest.
 * What the stack gets at a given window size depends on the first window's size, whose split Reset restores, and on the
 * window chrome, which differ between machines. Returns the stack's height: within a pixel of `height` unless a pane's
 * minimum stopped the sash.
 */
export async function sizeResultStack(scope, height) {
  const stackHeight = () => outputPane(scope).locator(part.resultStack).evaluate(stack => stack.clientHeight)
  let current = await stackHeight()
  for (let attempt = 0; attempt < 3 && Math.abs(current - height) > 1; attempt++) {
    await resizeOutputBy(scope, height - current)
    current = await stackHeight()
  }
  return current
}

/** Makes the output pane about `height` pixels tall by dragging the sash above it (the editor takes the rest; a pane's
 *  minimum may stop it). Returns the pane's height. */
export async function sizeOutput(scope, height) {
  const paneHeight = async () => (await outputPane(scope).boundingBox()).height
  let current = await paneHeight()
  for (let attempt = 0; attempt < 3 && Math.abs(current - height) > 2; attempt++) {
    await resizeOutputBy(scope, height - current)
    current = await paneHeight()
  }
  return current
}

/**
 * Pins the results layout to Stacked (queryResults.grid.layout), for suites whose steps find results by their stacked
 * captions, splitters and several grids at once. Tabs is the default (grouped results PR 14); the pin keeps those suites
 * and the grid and pivot benchmarks on Stacked. The grouped-results suite covers Tabs.
 */
export async function pinStackedResults(page) {
  const result = await page.evaluate(() => window.varia.updateSettings({ 'queryResults.grid.layout': 'stacked' }))
  if (!result.ok) throw new Error(result.error)
}
