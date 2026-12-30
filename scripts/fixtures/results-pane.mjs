// Shared by the results smoke suites and grid-bench.mjs.
import { expect } from './smoke.mjs'
import { activeDocument, documentTabId, dockQueryPopoutBack, editorGroups, editorTextbox, focusQueryWindow, gridCell, messages, messagesSash, messagesStrip, moveQueryToWindow, outputPane, outputSash, part, resultGrid } from './ui.mjs'

/** Run in one of two editor groups, move that query to its own window, and dock it with Messages still open. */
export async function checkResultsPopout(application, page, failures, checkContexts) {
  const tab = activeDocument(page), documentId = await documentTabId(tab)
  const results = target => outputPane(target, { panel: 'results', documentId })
  await page.keyboard.press('F5')
  await expect(gridCell(resultGrid(results(page)), 0, 0)).toBeVisible({ timeout: 30000 })
  const popout = await moveQueryToWindow(application, tab)
  popout.on('pageerror', error => failures.push(error.message))
  await focusQueryWindow(application, popout)
  expect(await popout.evaluate(() => typeof window.varia)).toBe('undefined')
  const output = results(popout), grid = resultGrid(output)
  await gridCell(grid, 0, 0).click()
  await expect(grid).toBeFocused()
  const strip = messagesStrip(output)
  if (await strip.getAttribute('aria-expanded') === 'false') await strip.click()
  const viewer = messages(output).getByRole('textbox')
  await viewer.focus()
  await expect(viewer).toBeFocused()
  await expect(editorTextbox(popout)).toHaveCount(1)
  await expect(editorTextbox(popout)).not.toBeFocused()
  await focusQueryWindow(application, page)
  await checkContexts(popout)
  await expect(viewer).toBeVisible()
  await dockQueryPopoutBack(popout)
  await expect.poll(() => popout.isClosed()).toBe(true)
  await page.bringToFront()
  await expect(gridCell(resultGrid(results(page)), 0, 0)).toBeVisible()
  await expect(messages(results(page)).getByRole('textbox')).toBeVisible()
  // Returning a whole window can join the main group. Restore the two visible editors before checking both.
  if (await editorGroups(page).count() === 1) {
    await editorTextbox(page).focus()
    await page.keyboard.press('ControlOrMeta+\\')
  }
  await expect(editorGroups(page)).toHaveCount(2)
  await checkContexts(page)
}

/** Grow one output by dragging its own separator toward the editor. */
export async function resizeOutputBy(scope, pixels) {
  const sash = outputSash(scope), page = sash.page()
  await expect(sash).toBeVisible()
  const vertical = await sash.getAttribute('aria-orientation') === 'vertical'
  const box = await sash.boundingBox()
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  try {
    await page.mouse.move(vertical ? x - pixels : x, vertical ? y : y - pixels, { steps: 5 })
  } finally { await page.mouse.up() }
}

/** The Messages strip's height and the height of the output view that holds it. */
export const stripSize = scope => messagesStrip(scope).evaluate(line => ({ strip: line.parentElement.offsetHeight, view: line.closest('[role="tabpanel"]').clientHeight }))

/** Drag the divider over an open Messages strip up by `pixels` (down when negative). */
export async function dragStrip(scope, pixels) {
  const sash = messagesSash(scope), page = sash.page(), box = await sash.boundingBox()
  const x = box.x + box.width / 2, y = Math.round(box.y + box.height / 2)
  await page.mouse.move(x, y)
  await page.mouse.down()
  try { await page.mouse.move(x, y - pixels, { steps: 5 }) } finally { await page.mouse.up() }
}

/** The strip's divider says the height drawn, within its range. Returns them. */
export async function stripValues(scope) {
  await expect.poll(async () => Number(await messagesSash(scope).getAttribute('aria-valuenow')) - (await stripSize(scope)).strip).toBe(0)
  const [now, min, max] = await messagesSash(scope).evaluate(sash => ['aria-valuenow', 'aria-valuemin', 'aria-valuemax'].map(name => Number(sash.getAttribute(name))))
  expect(now).toBeGreaterThanOrEqual(min)
  expect(now).toBeLessThanOrEqual(max)
  return { now, min, max }
}

/** Give output most of the available space once a run has opened it. */
export async function enlargeOutput(scope) {
  const sash = outputSash(scope)
  await expect(sash).toBeVisible()
  const extent = await sash.evaluate(element => {
    const box = element.getBoundingClientRect()
    return element.getAttribute('aria-orientation') === 'vertical' ? box.left - 240 : box.top - 150
  })
  if (extent > 0) await resizeOutputBy(scope, Math.min(300, extent))
}

/**
 * Makes the results stack `height` pixels tall by dragging the sash above the output pane, the editor taking the rest.
 * What the stack gets at a given window size depends on the editor group's size and on the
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

/** Request the extent along the split axis. The editor and output minima can limit it. */
export async function sizeOutput(scope, target) {
  // The separator anchors drags at integer CSS pixels. One pixel distinguishes the 729 and 730 px layouts.
  const axis = await outputSash(scope).getAttribute('aria-orientation') === 'vertical' ? 'offsetWidth' : 'offsetHeight'
  const extent = () => outputPane(scope).evaluate((element, axis) => element[axis], axis)
  let current = await extent()
  for (let attempt = 0; attempt < 3 && current !== target; attempt++) {
    await resizeOutputBy(scope, target - current)
    current = await extent()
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
