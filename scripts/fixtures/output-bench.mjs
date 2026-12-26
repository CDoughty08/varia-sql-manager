// Measure only after the fixture has established the requested window, group and document.
import { expect, within } from './smoke.mjs'
import {
  activeDocument, columnProfile, dockQueryPopoutBack, documentTabId, editorGroupForDocument, editorGroups, editorTextbox,
  gridCell, gridCellSelector, gridPart, hideOutput, messages, moreResultsTools, moveQueryToWindow, newQueryInGroupButton,
  outputPane, outputPosition, outputSash, outputStatus, outputView, part, pivotPanel, resultGrid, resultGridSelector,
  resultsToolbar, resultsToolsMenu, showOutput
} from './ui.mjs'
import { sizeOutput } from './results-pane.mjs'

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
const tick = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
const host = (page, id) => editorGroupForDocument(page, { id })
const pane = (page, id) => outputPane(page, { documentId: id })
const grid = output => resultGrid(output, 'Result 1')
const usable = async (output, first = '0') => {
  const cell = gridCell(grid(output), 0, 0)
  await expect(cell).toHaveText(first, { timeout: 30000 })
  await expect(cell).toBeInViewport()
  const bounds = await grid(output).locator(gridPart.scroller).boundingBox()
  if (!bounds || bounds.width < 1 || bounds.height < 1) throw Error('Benchmark grid has no usable viewport.')
}

// The app's capture handler can commit before our listener. Observe before dispatch,
// use the event timestamp and check for an already committed update too.
async function keyToPaint(page, chord, key, { id, previous }) {
  await page.evaluate(({ key, id, previous, output, cell, loading }) => {
    window.__outputPaint = new Promise(resolve => {
      let at
      const check = () => {
        if (at === undefined) return
        const panel = id ? document.querySelector(output + '[data-tab-id="' + CSS.escape(id) + '"]') : document.querySelector(output)
        // All F5 runs paint the same first value. Only accept data from the new query.
        if (!id && (!panel?.dataset.queryId || panel.dataset.queryId === previous)) return
        const node = panel?.querySelector(id ? '[role="log"]' : cell)
        if (!node?.checkVisibility({ visibilityProperty: true }) || !node.getClientRects().length) return
        if (id ? !/Message\s+1(?!\d)/.test(node.textContent) : node.matches(loading) || node.textContent !== '0') return
        observer.disconnect()
        requestAnimationFrame(() => resolve(performance.now() - at))
      }
      const observer = new MutationObserver(check)
      observer.observe(document.body, { childList: true, characterData: true, subtree: true, attributes: true })
      const start = event => {
        if (event.key.toLowerCase() !== key) return
        window.removeEventListener('keydown', start, true)
        at = event.timeStamp
        check()
      }
      window.addEventListener('keydown', start, true)
    })
  }, { key, id, previous, cell: gridCellSelector(0, 0), loading: gridPart.loadingCell, output: part.outputPanel })
  await page.keyboard.press(chord)
  return within(page.evaluate(() => window.__outputPaint), 30000, () => { throw Error(chord + ' did not paint the expected output.') })
}

export async function revealOutput(page, sql, { remount }) {
  const query = editorTextbox(page)
  let previous
  if (remount) {
    previous = await outputPane(page).getAttribute('data-query-id')
    expect(previous).toBeTruthy()
    await hideOutput(outputPane(page)).click()
  }
  // Check unmounting itself. The regular output locator filters out hidden sections.
  await expect(page.locator(part.outputPanel)).toHaveCount(0)
  await query.focus()
  await page.keyboard.press(mod + '+A')
  await page.keyboard.insertText(sql)
  const elapsed = await keyToPaint(page, 'F5', 'f5', { previous })
  await expect(outputStatus(page)).toContainText(/^Completed · /, { timeout: 60000 })
  await usable(outputPane(page))
  return elapsed
}

async function execute(page, id, sql) {
  const output = pane(page, id)
  const previous = await output.count() ? await output.getAttribute('data-query-id') : undefined
  await editorTextbox(host(page, id)).focus()
  await page.keyboard.press(mod + '+A')
  await page.keyboard.insertText(sql)
  await page.keyboard.press('F5')
  if (previous) await expect(output).not.toHaveAttribute('data-query-id', previous)
  await expect(outputStatus(output)).toContainText(/^Completed · /, { timeout: 60000 })
  await usable(output)
}

async function split(page, beside, down) {
  const count = await editorGroups(page).count()
  await newQueryInGroupButton(host(page, beside)).click()
  await expect(host(page, beside)).toHaveCount(0)
  const id = await documentTabId(activeDocument(page))
  if (id === beside) throw Error('Expected a new query in the source group.')
  await editorTextbox(host(page, id)).focus()
  if (down) await page.keyboard.press(mod + '+K')
  await page.keyboard.press(mod + '+\\')
  await expect(editorGroups(page)).toHaveCount(count + 1)
  await expect(host(page, id)).toBeVisible()
  return id
}

async function installMeter(page) {
  await page.evaluate(() => {
    // Measure at the shared worker boundary, including reads that bypass ResultClient.read.
    const client = window.__variaResults, worker = client.worker, post = worker.postMessage.bind(worker)
    const types = new Set(['window', 'prefetch', 'measure', 'rowBytes', 'profile', 'selectionStats'])
    const pending = new Map()
    let peak = 0, reads = 0
    worker.postMessage = function (message, ...args) {
      const result = post(message, ...args)
      const { type, id } = message
      if (types.has(type)) {
        pending.set(id, type)
        reads++
        peak = Math.max(peak, pending.size)
      } else if (type === 'cancel' && ['window', 'prefetch', 'measure'].includes(pending.get(id))) {
        // Only these reads release their slot without waiting for a terminal response.
        pending.delete(id)
      }
      return result
    }
    // Retire a reply as it enters the client. Another Worker listener can run after
    // the promise continuation has already posted the next read in that slot.
    const receive = client.received.bind(client)
    client.received = message => {
      if (message.type !== 'progress') pending.delete(message.id)
      return receive(message)
    }
    window.__outputMeter = () => {
      if (worker !== client.worker) throw Error('Result worker replaced during measurement.')
      return { outstanding: pending.size, peak, reads }
    }
  })
}

async function settle(page) {
  // Prefetch can start after two idle frames. Allow it to appear before sampling a quiet boundary.
  const meter = () => page.evaluate(() => window.__outputMeter())
  await expect.poll(async () => {
    const before = await meter()
    if (before.outstanding) return false
    await tick(page)
    await tick(page)
    const after = await meter()
    return after.outstanding === 0 && before.reads === after.reads
  }, { timeout: 30000 }).toBe(true)
}

// Arm the observers before taking the timestamp. A same-origin popout can reach its opener's
// grids, so both windows receive their scrolls in one task, without staggering Playwright calls.
async function simultaneous(page, ids, popoutId) {
  return page.evaluate(async ({ ids, popoutId, output, firstGrid, firstCell, parts }) => {
    const main = popoutId ? window.opener.document : document
    const targets = ids.map(id => {
      const doc = id === popoutId ? document : main
      const panel = doc.querySelector(output + '[data-tab-id="' + CSS.escape(id) + '"]')
      const root = panel?.querySelector(firstGrid), view = root?.querySelector(parts.scroller)
      const row = root?.querySelector(firstCell)?.parentElement
      const height = row?.offsetHeight, body = view?.clientHeight - root?.querySelector(parts.head)?.offsetHeight
      const max = view?.scrollHeight - view?.clientHeight
      if (!height || !(body > 0) || !(max > 0) || !view.clientWidth || view.scrollLeft || doc.hidden || !row.checkVisibility({ visibilityProperty: true })) {
        throw Error('A jump has no painted, scrollable viewport for query ' + id)
      }
      // W1 fits under the native scroll cap. The sticky header covers the first header-height pixels.
      const count = Number(root.getAttribute('aria-rowcount')) - 1
      if (count !== 100000 || Math.abs(max + body - count * height) > 1) throw Error('Unexpected W1 viewport: ' + JSON.stringify({ count, body, max, height }))
      return { view, rows: row.parentElement, height, body, max, win: doc.defaultView }
    })
    const first = parts.cell + '[aria-colindex="2"]', loading = parts.loadingCell + '[aria-colindex]'
    const attempts = []
    // With one active sample per jump, p95 needs at least 20 jumps to exclude a single outlier.
    const fractions = [0.7, 0.2, 0.85, 0.4, 0.05, 0.62, 0.33, 0.94]
    if (ids.length === 1 || ids.length === 4) {
      // Use the same 40 active jumps for a folded output and the four-way split.
      fractions.push(0.25, 0.75, 0.11, 0.51, 0.3, 0.9, 0.16, 0.66, 0.46, 0.8, 0.56, 0.02)
      fractions.push(...fractions)
    }
    if (ids.length === 5) fractions.push(0.25, 0.75)
    for (const fraction of fractions) {
      let started
      const painted = targets.map(({ view, rows, height, body, max, win }) => new Promise((resolve, reject) => {
        const top = Math.round(fraction * max)
        const observer = new MutationObserver(() => {
          const offset = view.scrollTop
          if (Math.abs(offset - top) > 1) return
          const start = Math.floor(offset / height), end = Math.ceil((offset + body) / height)
          // GridView recycles a small pool, not necessarily in row order. Hidden slots lose their ARIA indices.
          let seen = 0
          for (const row of rows.children) {
            const index = Number(row.getAttribute('aria-rowindex')) - 2
            if (index < start || index >= end) continue
            if (row.querySelector(loading) || row.querySelector(first)?.textContent !== String(index)) return
            seen++
          }
          if (seen !== end - start) return
          observer.disconnect()
          win.requestAnimationFrame(() => { win.clearTimeout(timer); resolve(performance.now() - started) })
        })
        const timer = win.setTimeout(() => {
          observer.disconnect()
          reject(Error('A grid failed to paint its jump: ' + JSON.stringify({ fraction, top, actual: view.scrollTop, body })))
        }, 15000)
        observer.observe(rows, { childList: true, characterData: true, attributes: true, attributeFilter: ['aria-rowindex', 'class'], subtree: true })
      }))
      started = performance.now()
      for (let i = 0; i < targets.length; i++) {
        const { view, max } = targets[(attempts.length + i) % targets.length]
        view.scrollTop = Math.round(fraction * max)
      }
      attempts.push(await Promise.all(painted))
    }
    return attempts
  }, { ids, popoutId, output: part.outputPanel, firstGrid: resultGridSelector(), firstCell: gridCellSelector(0, 0), parts: gridPart })
}

async function lastStackPaint(page, ids) {
  return page.evaluate(async ({ ids, output, stack, last, cell }) => {
    const lists = ids.map(id => document.querySelector(output + '[data-tab-id="' + CSS.escape(id) + '"]')?.querySelector(stack))
    let started
    const painted = lists.map(list => new Promise((resolve, reject) => {
      const observer = new MutationObserver(() => {
        const node = list.querySelector(last)?.querySelector(cell)
        if (node?.textContent !== '0') return
        const box = node.getBoundingClientRect(), viewport = list.getBoundingClientRect()
        if (!box.height || box.bottom <= viewport.top || box.top >= viewport.bottom) return
        observer.disconnect()
        requestAnimationFrame(() => { clearTimeout(timer); resolve(performance.now() - started) })
      })
      const timer = setTimeout(() => { observer.disconnect(); reject(Error('Last row of a stack did not paint.')) }, 30000)
      observer.observe(list, { subtree: true, childList: true, characterData: true, attributes: true })
    }))
    const ends = lists.map(list => list.scrollHeight)
    started = performance.now()
    lists.forEach((list, i) => { list.scrollTop = ends[i] })
    return Math.max(...await Promise.all(painted))
  }, { ids, output: part.outputPanel, stack: part.resultStack, last: resultGridSelector('Result 1000'), cell: gridCellSelector(0, 0) })
}

async function withOutputViewport(page, measure) {
  // Give four groups and the Right split enough space even on a small desktop.
  const screen = await page.context().newCDPSession(page)
  const size = async (width, height) => {
    await screen.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height])
    await tick(page)
  }
  try {
    await size(1600, 1000)
    return await measure(size)
  } finally {
    await screen.send('Emulation.clearDeviceMetricsOverride')
    await screen.detach()
  }
}

const sql = '-- varia-fake: sets=W1*100000 messages=1'

export async function measureOutputs({ app, page, stats, resetStats, heapBytes, segment, stress = false }) {
  const begin = performance.now()
  return withOutputViewport(page, size => splitWorkload({ app, page, stats, resetStats, heapBytes, segment, stress, size, begin }))
}

// Use the one remaining query after the split workload and its final heap, cache and long-task samples.
export async function measureFoldedOutput(page) {
  return withOutputViewport(page, async () => {
    await expect(editorGroups(page)).toHaveCount(1)
    const id = await documentTabId(activeDocument(page)), output = pane(page, id)
    await execute(page, id, sql)
    const toggle = name => resultsToolbar(output).getByRole('button', { name, exact: true })
    await toggle('Column Profile').click()
    await expect(columnProfile(output)).toContainText('100,000 rows', { timeout: 30000 })
    await toggle('Pivot Results').click()
    await expect(pivotPanel(output)).toBeVisible()
    await outputPosition(output).click()
    await expect(outputSash(output)).toHaveAttribute('aria-orientation', 'vertical')
    await sizeOutput(output, 360)

    const checkRail = async () => {
      const rail = output.getByRole('group', { name: 'Result panels', exact: true })
      await expect(rail.getByRole('button')).toHaveCount(2)
      for (const name of ['Column Profile', 'Pivot']) {
        const button = rail.getByRole('button', { name: 'Show ' + name, exact: true })
        await expect(button).toBeInViewport()
        await expect(button).toHaveAttribute('aria-expanded', 'false')
      }
      await expect(columnProfile(output)).toHaveCount(0)
      await expect(pivotPanel(output)).toHaveCount(0)
      expect((await grid(output).boundingBox()).width).toBeGreaterThanOrEqual(160)
      const width = (await output.boundingBox()).width
      expect(width).toBeLessThan(440)
      return width
    }
    await usable(output)
    await settle(page)
    const width = await checkRail()
    const jumps = (await simultaneous(page, [id])).flat()
    expect(jumps).toHaveLength(40)
    expect(await checkRail()).toBe(width)
    // Restore this query's output before the optional live run.
    await outputPosition(output).click()
    await expect(outputSash(output)).toHaveAttribute('aria-orientation', 'horizontal')
    await toggle('Pivot Results').click()
    await toggle('Column Profile').click()
    await expect(toggle('Column Profile')).toHaveAttribute('aria-pressed', 'false')
    return { width, jumps }
  })
}

async function splitWorkload({ app, page, stats, resetStats, heapBytes, segment, stress, size, begin }) {
  await segment('four visible query outputs')
  const one = await documentTabId(activeDocument(page))
  await installMeter(page)
  await execute(page, one, sql)
  await settle(page)
  const heap = await heapBytes()
  const ids = [one]
  for (const [source, down] of [[one, false], [one, true]]) ids.push(await split(page, source, down))
  ids.push(await split(page, ids[1], true))
  const outputs = ids.map(id => pane(page, id))
  for (const id of ids.slice(1)) await execute(page, id, sql)
  for (const output of outputs) {
    await sizeOutput(output, 245)
    await usable(output)
  }
  await settle(page)
  await gridCell(grid(outputs.at(-1)), 0, 0).click()
  expect(await documentTabId(activeDocument(page))).toBe(ids.at(-1))
  for (const output of outputs) {
    const view = await grid(output).locator(gridPart.scroller).boundingBox()
    if (!view || view.height < 40) throw Error('The output has fewer than two usable rows.')
  }
  await resetStats()
  const jumps = await simultaneous(page, ids)
  const frames = (await stats()).frames
  if (!frames.length) throw Error('Expected grid frame timings for the four output groups.')
  await segment('return to Messages')
  const key = ids.at(-1), last = outputs.at(-1)
  await outputView(last, /^Messages/).click()
  await expect(messages(last)).toContainText('Message 1')
  const restores = []
  for (let pass = 0; pass < 5; pass++) {
    await newQueryInGroupButton(host(page, key)).click()
    await expect(last).toHaveCount(0)
    const extra = await documentTabId(activeDocument(page))
    await editorTextbox(host(page, extra)).focus()
    restores.push(await keyToPaint(page, mod + '+W', 'w', { id: key }))
    await expect(messages(last)).toContainText('Message 1')
  }
  await outputView(last, /^Results/).click()
  await segment('many sets in four groups')
  for (const id of ids) await execute(page, id, '-- varia-fake: sets=M1*1000')
  const stacks = []
  for (let pass = 0; pass < 5; pass++) {
    if (pass) await Promise.all(outputs.map(out => out.locator(part.resultStack).evaluate(list => { list.scrollTop = 0 })))
    await Promise.all(outputs.map(out => expect(gridCell(grid(out), 0, 0)).toBeInViewport()))
    stacks.push(await lastStackPaint(page, ids))
    await Promise.all(outputs.map(out => expect(gridCell(resultGrid(out, 'Result 1000'), 0, 0)).toBeInViewport()))
  }
  await segment('profiles in two windows')
  for (const id of ids) await execute(page, id, sql)
  const openProfile = async output => {
    await moreResultsTools(output).click()
    await resultsToolsMenu(page).getByRole('menuitemcheckbox', { name: 'Column Profile', exact: true }).click()
    await expect(columnProfile(output)).toBeVisible()
  }
  for (const output of outputs) {
    await openProfile(output)
    await usable(output)
  }
  const profileSamples = []
  for (let pass = 0; pass < 2; pass++) {
    await segment('prepare fifth query')
    // Give the popout its own fifth query. Closing it after dock-back preserves all
    // four original groups, regardless of Dockview's choice of dock-back target.
    await newQueryInGroupButton(host(page, one)).click()
    await expect(host(page, one)).toHaveCount(0)
    const fifth = await documentTabId(activeDocument(page))
    await execute(page, fifth, sql)
    await openProfile(pane(page, fifth))
    await segment('open query window')
    const child = await moveQueryToWindow(app, activeDocument(page))
    // Smoke windows can start hidden. A throttled child takes seconds for the same frames.
    await app.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows()
      const popout = windows.find(win => win.webContents.getURL() === 'about:blank')
      if (!popout || windows.length !== 2) throw Error('Expected one main window and one query window.')
      popout.setContentSize(960, 740)
      popout.showInactive()
      if (windows.some(win => !win.isVisible() || win.isMinimized())) throw Error('Expected both native windows to be shown.')
    })
    for (const surface of [page, child]) await expect.poll(() => surface.evaluate(() => document.visibilityState)).toBe('visible')
    const moved = pane(child, fifth)
    await expect(columnProfile(moved)).toBeVisible()
    for (const output of [...outputs, moved]) {
      await usable(output)
      await expect(columnProfile(output)).toContainText('100,000 rows', { timeout: 30000 })
    }
    await settle(page)
    await expect.poll(async () => (await stats()).grids).toBe(5)
    await segment('jump in two windows')
    profileSamples.push(...await simultaneous(child, [...ids, fifth], fifth))
    await segment('dock query window')
    await dockQueryPopoutBack(child)
    await page.bringToFront()
    await expect(host(page, fifth)).toBeVisible()
    await editorTextbox(host(page, fifth)).focus()
    await page.keyboard.press(mod + '+W')
    await expect(host(page, fifth)).toHaveCount(0)
    await expect(editorGroups(page)).toHaveCount(4)
    await Promise.all(outputs.map(out => expect(grid(out)).toBeInViewport()))
    await expect.poll(async () => (await stats()).grids).toBe(ids.length)
    await settle(page)
    await segment('hide, resize and rerun')
    const reads = await page.evaluate(() => window.__outputMeter().reads)
    for (const out of outputs) await hideOutput(out).click()
    await expect(page.locator(part.outputPanel)).toHaveCount(0)
    await expect.poll(async () => (await stats()).grids).toBe(0)
    await size(1360, 840)
    await size(1600, 1000)
    await settle(page)
    expect((await stats()).grids).toBe(0)
    expect(await page.evaluate(() => window.__outputMeter().reads)).toBe(reads)
    for (const id of ids) await showOutput(host(page, id)).click()
    for (const id of ids) await execute(page, id, sql)
  }
  for (const output of outputs) {
    await columnProfile(output).getByRole('button', { name: 'Close Column Profile', exact: true }).click()
    await expect(columnProfile(output)).toHaveCount(0)
  }
  await settle(page)
  if (stress) {
    await segment('sixteen visible query outputs')
    // Give all sixteen editors space for a full row even on a laptop. Keep this out of normal timings.
    await size(3200, 2100)
    for (const id of ids.slice()) ids.push(await split(page, id, false))
    for (const id of ids.slice()) ids.push(await split(page, id, true))
    await segment('execute in sixteen editors')
    for (const id of ids.slice(4)) await execute(page, id, sql)
    const all = ids.map(id => pane(page, id))
    for (const output of all) await usable(output)
    await segment('jump in sixteen editors')
    await simultaneous(page, ids)
    await settle(page)
    console.log('Sixteen outputs painted every jump.')
  }
  await segment('release all other outputs')
  for (const id of ids.slice(1).reverse()) {
    await editorTextbox(host(page, id)).focus()
    await page.keyboard.press(mod + '+W')
    await expect(host(page, id)).toHaveCount(0)
  }
  if (stress) await size(1600, 1000)
  await settle(page)
  await expect.poll(async () => (await stats()).grids).toBe(1)
  const meter = await page.evaluate(() => window.__outputMeter())
  if (!meter.reads || !meter.peak) throw Error('No result reads recorded in the multi-output workload.')
  const cache = (await stats()).client
  const recovered = await heapBytes()
  return { jumps, frames, restores, stacks, profileSamples, meter, cache, growth: (recovered - heap) / 1e6, duration: performance.now() - begin }
}
