import { expect } from './smoke.mjs'
import { conversionSql, cteInput, cteOutput, fullKeySample, googleStarSample, groupedSample, hintBatch, hintInsert, hintJob, hintParameter, hintPositional, hintRead, hintSamples, hintWrite, implicitSample, keySample, importSample, inferenceSample, inspectionSample, namedSample, nestedSample, scopeSample, scriptJob, starMappingSample, starSample, traceSample, valuesSample, wideStarColumns, wideStarSample } from '../../tests/fixtures/backend/query-hints.mjs'
import {
  clickToClose, dialogClosed, dialogWindow, editorDocumentKeys, editorHover, editorLines, editorSurface, editorText, editorTextbox, editorWordPoint, openMenus, peekCard,
  gridCell, hideOutput, liveGrid, messages, movePane, outputPane, pane, planCanvas, queryHintHistory, queryHintPlanHistory, queryHintPlan, queryHintJobDetails, queryHintJobStatements, resultGrid, resultTab, queryHintActions, queryHintAt, queryHintGaps, queryHintLabels, queryHintSeams, queryHintMenuItem, queryHintOptions, queryHintOverflow, queryHintParameter, queryTraceHighlights,
  queryRunCost, queryRunReview,
  quickFixMenu, quickInput, quickInputActive, quickInputBox, quickInputRows, starExpansionNotice, toasts
} from './ui.mjs'

const snapshot = page => page.evaluate(() => window.__variaQueryHints.snapshot())
const mount = (page, items, options) => page.evaluate(({ items, options }) => window.__variaQueryHints.mount(items, options), { items, options })
const dispose = page => page.evaluate(() => window.__variaQueryHints.dispose())
const anchor = (line, column, label, kind = 'outputType') =>
  ({ line, column, label, kind, evidence: 'Indexed column', projection: 1, statementScope: 1 })
const linedUp = (...xs) => xs.every(Number.isFinite) && Math.max(...xs) - Math.min(...xs) <= 2

/** Inspect the painted glyph position, excluding padding used to align short expressions. */
async function positions(labels) {
  return labels.evaluateAll(nodes => nodes.map(node => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const start = text.data.search(/\S/)
      if (start === -1) continue
      const range = document.createRange()
      range.setStart(text, start)
      range.setEnd(text, start + 1)
      return range.getBoundingClientRect().left
    }
    return null
  }))
}

// Exercise Monaco's clipboard handlers with a private payload. This keeps the user's
// clipboard intact and preserves fixture columns without typing's auto-indent.
async function pasteScript(page, mod, sql) {
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+A`)
  await editorTextbox(page).evaluate((input, text) => {
    const data = new DataTransfer()
    data.setData('text/plain', text)
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
  }, sql)
  // A busy renderer can take longer than the Linux poll default to answer the
  // first snapshot after opening a query. Wait for the exact edit, never paste twice.
  await expect.poll(async () => (await snapshot(page)).text.replaceAll('\r\n', '\n'), { timeout: 15000 }).toBe(sql)
}

export async function checkQueryHintEditor(page, mod) {
  const sql = 'SELECT\n    [a],\n    customer_name,  -- billing contact\n    total\nFROM dbo.Invoices'
  await pasteScript(page, mod, sql)
  await page.keyboard.press('Escape')
  const labels = queryHintLabels(page)
  const original = await snapshot(page)
  expect(original.text.replaceAll('\r\n', '\n')).toBe(sql)
  const items = [anchor(2, 8, 'tinyint'), anchor(3, 18, 'varchar(64)'), anchor(4, 10, 'decimal(12,2)')]
  const action = { line: 1, column: 1, statement: true, label: 'View Retained Results', evidence: 'Retained result' }
  expect(await mount(page, [...items, action], { align: 'projection' })).toBe(true)
  await expect(labels).toHaveCount(3)
  expect((await editorText(page)).replaceAll('\u00a0', ' ')).toBe(sql)
  await expect(queryHintActions(page).filter({ hasText: 'View Retained Results' })).toBeVisible()
  await expect(editorLines(page).nth(2)).toHaveText(/customer_name,\s+varchar\(64\)\s+--\s+billing\s+contact/)
  await expect.poll(async () => {
    const xs = await positions(labels)
    return xs.length === 3 && linedUp(...xs)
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

  // Monaco splits long injections on ASCII lines. Adjacent pieces of one hint must
  // keep a continuous fill and must not repeat a margin intended for its first piece.
  const long = 'customer_identifier_from_the_original_invoice_detail_records'
  expect(await mount(page, [anchor(4, 10, long)], { align: 'off', maxWidth: 600 })).toBe(true)
  await expect.poll(async () => (await labels.allTextContents()).join('').trim()).toBe(long)
  const seams = await queryHintSeams(page)
  expect(seams.length).toBeGreaterThan(0)
  for (const seam of seams) {
    expect(Math.abs(seam.gap)).toBeLessThanOrEqual(1)
    expect(seam.radius).toEqual(['0px', '0px'])
    expect(seam.margin).toBe('0px')
  }

  expect(await mount(page, [...items, action, { ...action, label: 'View in Query History' }], { align: 'off', actionCap: 1 })).toBe(true)
  await expect(queryHintOverflow(page)).toBeVisible()
  await expect.poll(async () => {
    const xs = await positions(labels)
    return xs.length === 3 && xs.every(x => x !== null) && xs[1] - xs[0] > 20
  }).toBe(true)
  await captureEditor(page, 'action-overflow')
  // Copy exactly the selected SQL. Pasting into the same editor also exercises synchronous invalidation.
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+A`)
  const copied = await editorTextbox(page).evaluate(input => {
    const data = new DataTransfer()
    input.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: data }))
    return data.getData('text/plain').replaceAll('\r\n', '\n')
  })
  expect(copied).toBe(sql)
  await page.keyboard.insertText('SELECT 0')
  await expect(labels).toHaveCount(0)
  await expect(queryHintActions(page)).toHaveCount(0)
  await pasteScript(page, mod, copied)
  await dispose(page)
  await checkPressBeforePaint(page)
  await checkPressOnHint(page, mod)
  await checkAlignedMultiple(page, mod)
  await checkWrappedHintAlignment(page, mod)
  if (process.platform !== 'linux') {
    await checkHintColumnSelection(page, mod, false)
    await checkHintColumnSelection(page, mod, true)
  }
  console.log('Query hints preserve SQL, selection and scroll and support aligned and compact layouts, inspection and overflow.')
}

// A hint that arrives between a frame and a press redraws the pressed line. The caret still goes where the user pressed,
// or beside the hint when it is drawn under the pointer.
async function checkPressBeforePaint(page) {
  const press = async (hint, underPointer) => {
    await editorTextbox(page).focus()
    await page.keyboard.press(editorDocumentKeys.top)
    await expect.poll(async () => (await snapshot(page)).selections[0].positionLineNumber).toBe(1)
    const point = await editorWordPoint(page, 'customer_name')
    await page.evaluate(item => {
      window.__variaPress = undefined
      window.addEventListener('mousedown', event => {
        const pressed = event.target, mounted = window.__variaQueryHints.mount([item], { align: 'off', maxWidth: 600 })
        window.addEventListener('mousedown', () => { window.__variaPress = { mounted, redrawn: !pressed.isConnected } }, { once: true })
      }, { capture: true, once: true })
    }, hint)
    await page.mouse.click(point.x, point.y)
    expect(await page.evaluate(() => window.__variaPress)).toEqual({ mounted: true, redrawn: true })
    expect(await queryHintAt(page, point)).toBe(underPointer)
    await expect(editorTextbox(page)).toBeFocused()
    const [caret] = (await snapshot(page)).selections
    expect(caret).toMatchObject({ positionLineNumber: 3, selectionStartLineNumber: 3, selectionStartColumn: caret.positionColumn })
    await page.mouse.move(0, 0)
    await dispose(page)
    await expect(queryHintLabels(page)).toHaveCount(0)
    return caret.positionColumn
  }
  const column = await press(anchor(3, 18, 'varchar(64)'), false)
  expect(column).toBeGreaterThan(5)
  expect(column).toBeLessThan(18)
  expect(await press(anchor(3, 5, 'customer name from the original invoice'), true)).toBe(5)
}

// A click on a label, or on the space that lines it up, goes to the text the hint belongs to, as one right of a line's end does.
async function checkPressOnHint(page, mod) {
  await pasteScript(page, mod, 'SELECT\n    a,\n    customer_name\nFROM dbo.Invoices\nORDER BY 2')
  await page.keyboard.press('Escape')
  const caret = async () => { const [{ positionLineNumber: line, positionColumn: column, selectionStartLineNumber: from }] = (await snapshot(page)).selections; return { line, column, from } }
  const start = async () => {
    await editorTextbox(page).focus()
    await page.keyboard.press(editorDocumentKeys.top)
    await expect.poll(caret).toEqual({ line: 1, column: 1, from: 1 })
  }
  expect(await mount(page, [anchor(2, 6, 'tinyint'), anchor(3, 18, 'varchar(64)'), { line: 5, column: 11, label: 'customer_name', kind: 'ordinal', evidence: 'ORDER BY position 2', statementScope: 1 }], { align: 'projection' })).toBe(true)
  await expect(queryHintLabels(page)).toHaveCount(3)
  await expect(queryHintGaps(page)).not.toHaveCount(0)
  for (const [target, at] of [[queryHintGaps(page).first(), { line: 2, column: 7 }], [queryHintLabels(page).first(), { line: 2, column: 7 }], [queryHintLabels(page).last(), { line: 5, column: 11 }]]) {
    await start()
    await target.click()
    await expect.poll(caret).toEqual({ ...at, from: at.line })
    await expect(editorTextbox(page)).toBeFocused()
    await start()
    await target.click({ modifiers: ['Shift'] })
    await expect.poll(caret).toEqual({ ...at, from: 1 })
  }
  await page.mouse.move(0, 0)
  await dispose(page)
}

async function checkHintColumnSelection(page, mod, backwards) {
  const sql = 'SELECT 1, abcdef;\nSELECT 2, abcdef;\nSELECT 3, abcdef;'
  await pasteScript(page, mod, sql)
  await page.keyboard.press('Escape')
  await page.keyboard.press(editorDocumentKeys.top)
  await page.keyboard.press('End')
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowLeft')
  expect((await snapshot(page)).selections[0]).toMatchObject({ positionLineNumber: 1, positionColumn: 14 })
  if (backwards) for (let i = 0; i < 7; i++) await page.keyboard.press('Shift+ArrowLeft')
  expect(await mount(page, [anchor(1, 9, 'int')])).toBe(true)
  await expect(queryHintLabels(page)).toHaveCount(1)
  await page.keyboard.press(`${mod}+Shift+Alt+ArrowDown`)
  if (!backwards) await page.keyboard.press(`${mod}+Shift+Alt+ArrowRight`)
  await page.keyboard.insertText('X')
  const expected = backwards ? 'SELECTXdef;\nSELECTXdef;\nSELECT 3, abcdef;' : 'SELECT 1, abcXef;\nSELECT 2, abcXef;\nSELECT 3, abcdef;'
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(expected)
  await dispose(page)
}

async function checkWrappedHintAlignment(page, mod) {
  const sql = 'SELECT\n\ta,\n\tinvoice_total,\n\tvery_long_column_name_outside_the_gap_limit\nFROM dbo.Invoices'
  const labels = queryHintLabels(page)
  const wrap = enabled => page.evaluate(on => window.varia.updateSettings({
    'textEditor.sql.wordWrap': on ? true : null,
    'textEditor.monaco.wordWrapMode': on ? 'wordWrapColumn' : null,
    'textEditor.monaco.wordWrapColumn': on ? 40 : null
  }), enabled)
  try {
    expect(await wrap(true)).toMatchObject({ ok: true })
    await pasteScript(page, mod, sql)
    await page.keyboard.press('Escape')
    await expect.poll(() => editorLines(page).count()).toBeGreaterThan(5)
    const before = await editorLines(page).count()
    const sites = sql.split('\n').slice(1, 4).map((line, i) => anchor(i + 2, line.replace(/,$/, '').length + 1, 'int'))
    expect(await mount(page, sites, { align: 'statement' })).toBe(true)
    await expect.poll(async () => {
      const xs = await positions(labels)
      return xs.length >= 2 && linedUp(xs[0], xs[1])
    }).toBe(true)
    expect(await editorLines(page).count()).toBe(before)
    await captureEditor(page, 'aligned-tabs-wrap')
  } finally {
    await dispose(page)
    expect(await wrap(false)).toMatchObject({ ok: true })
  }
}

async function checkAlignedMultiple(page, mod) {
  const sql = 'SELECT\n    a,\n    b,\n    cde\nFROM dbo.SampleOrders\nORDER BY 2'
  await pasteScript(page, mod, sql)
  await page.keyboard.press('Escape')
  const labels = queryHintLabels(page)
  const items = [
    anchor(2, 6, 'tinyint'),
    anchor(3, 6, 'varchar(64)'), anchor(3, 6, 'nullable', 'nullability'),
    anchor(4, 8, 'decimal(12,2)'), anchor(4, 8, 'nullable', 'nullability'),
    { line: 6, column: 11, label: 'b', kind: 'ordinal', evidence: 'ORDER BY position 2', statementScope: 1 }
  ]
  const show = async (sites, align) => {
    const { text, version, selections } = await snapshot(page)
    expect(await mount(page, sites, align ? { align } : undefined)).toBe(true)
    await expect(labels).toHaveText(sites.map(item => item.label))
    await expect.poll(async () => {
      const xs = await positions(labels)
      if (xs.length !== sites.length || !xs.every(Number.isFinite)) return false
      const [a, b, bNull, cde, cdeNull, ordinal, next] = xs
      if (!linedUp(a, b, cde) || !linedUp(bNull, cdeNull)) return false
      if (align === 'projection') return ordinal - a > 4
      if (!linedUp(a, b, cde, ordinal)) return false
      return next === undefined || (align === 'editor' ? linedUp(a, next) : next - a > 20)
    }).toBe(true)
    // Measure the visible gap between tints independently of the two columns of text.
    const pairs = await labels.evaluateAll(nodes => [1, 3].map(i => {
      const type = nodes[i].getBoundingClientRect(), nullable = nodes[i + 1].getBoundingClientRect()
      const inset = node => Number(/^inset\(0px ([\d.]+)px(?: round .+)?\)$/.exec(getComputedStyle(node, '::after').clipPath)?.[1])
      return { gap: nullable.left - type.right + inset(nodes[i]) + inset(nodes[i + 1]), dy: nullable.top - type.top }
    }))
    for (const { gap, dy } of pairs) {
      expect(gap).toBeGreaterThanOrEqual(5)
      expect(Math.abs(dy)).toBeLessThanOrEqual(1)
    }
    await expect.poll(() => painted(labels)).toMatchObject(sites.map(() => ({ fill: 9 })))
    expect(await snapshot(page)).toMatchObject({ text, version, selections })
  }
  await show(items)
  await captureEditor(page, 'aligned-multiple')
  // Every projected column is inside the selection. Include the independent spacer
  // before the first label and the margin that lines up the two nullable labels.
  const xs = await positions(labels)
  await page.keyboard.press(`${mod}+A`)
  await expect.poll(() => labels.evaluateAll(nodes => {
    const first = nodes[0]?.previousElementSibling
    if (first?.textContent !== '\u00a0' || !nodes.some(node => parseFloat(getComputedStyle(node).marginInlineStart) > 0)) return false
    return [first, ...nodes.slice(0, 5)].every(node => {
      const mask = getComputedStyle(node, '::before'), box = node.getBoundingClientRect()
      const row = node.parentElement.getBoundingClientRect()
      const margin = parseFloat(getComputedStyle(node).marginInlineStart)
      return mask.content === '""' && mask.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        Math.abs(box.top - row.top) < 1 && Math.abs(parseFloat(mask.height) - row.height) < 1 &&
        Math.abs(parseFloat(mask.marginInlineStart) + margin) < 1 && Math.abs(parseFloat(mask.width) - box.width - margin) < 1
    })
  })).toBe(true)
  expect(await positions(labels)).toEqual(xs)
  await captureEditor(page, 'selected-labels')
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => labels.evaluateAll(nodes => nodes.every(node => getComputedStyle(node, '::before').content === 'none'))).toBe(true)
  await show(items, 'projection')
  await captureEditor(page, 'aligned-group')
  await dispose(page)

  const next = 'SELECT invoice_total'
  await pasteScript(page, mod, sql + ';\n\n' + next + '\nFROM dbo.Invoices')
  await page.keyboard.press('Escape')
  const batch = [...items, { ...anchor(8, next.length + 1, 'money'), projection: 2, statementScope: 2 }]
  await show(batch)
  await show(batch, 'editor')
  await captureEditor(page, 'aligned-editor', 210)
  await dispose(page)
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
  const [left, right] = (await Promise.all([sibling.boundingBox(), owner.boundingBox()])).sort((a, b) => a.x - b.x)
  await page.screenshot({ path: imagePath('split-editor'), clip: {
    x: left.x, y: left.y, width: right.x + right.width - left.x, height: Math.min(160, left.height, right.height)
  } })
  await editorTextbox(sibling).focus()
  await expect(queryHintLabels(sibling)).toHaveCount(0)
  await dispose(page)
  await expect(queryHintLabels(owner)).toHaveCount(0)
  await editorTextbox(owner).focus()
}

const imagePath = name => 'artifacts/query-hints-' + name + '.png'
const labels = page => queryHintLabels(page)
const option = (page, label) => quickInputRows(page).filter({ hasText: label })

async function captureEditor(page, name, height = 170, width = 720) {
  const box = await editorSurface(page).boundingBox()
  await page.screenshot({ path: imagePath(name), clip: { ...box, width: Math.min(box.width, width), height: Math.min(box.height, height) } })
}

// Reopening Query Editor can leave half the window for SQL. Give the statement
// actions room beside the query so these checks exercise each button directly.
async function withHintWidth(page, minimum, check, preferred = minimum) {
  const explorer = pane(page, 'explorer')
  const width = async () => (await editorSurface(page).boundingBox())?.width ?? 0
  const before = await width()
  const restore = before < preferred && await explorer.isVisible()
  try {
    if (restore) {
      await movePane(page, 'explorer', 'close')
      await expect(explorer).toBeHidden()
      await expect.poll(width).toBeGreaterThan(before)
    }
    await expect.poll(width).toBeGreaterThanOrEqual(minimum)
    await check()
  } finally {
    if (restore && !await explorer.isVisible()) {
      await editorTextbox(page).focus()
      await page.keyboard.press('F8')
      await expect(explorer).toBeVisible()
      await editorTextbox(page).focus()
    }
  }
}

async function settings(page, values) {
  const patch = Object.fromEntries(Object.entries(values).map(([key, value]) => ['textEditor.queryHints.' + key, value]))
  expect(await page.evaluate(change => window.varia.updateSettings(change), patch)).toMatchObject({ ok: true })
}

const activity = async languageCalls => Promise.all(['query.execute', 'query.executeMulti', 'language.hydrate', 'bigquery.dryRun']
  .map(async method => (await languageCalls(method)).length))

const accent = { dark: '#ffcd80', light: '#884800' }
const resetKeys = patch => Object.fromEntries(Object.keys(patch).map(key => [key, null]))

// Chromium can serialize color-mix() as color(srgb ...) or rgba(). Compare the actual sRGB channels.
const painted = locator => locator.evaluateAll(nodes => {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const rgba = color => {
    context.clearRect(0, 0, 1, 1)
    context.fillStyle = color
    context.fillRect(0, 0, 1, 1)
    return context.getImageData(0, 0, 1, 1).data
  }
  return nodes.map(node => {
    const css = getComputedStyle(node)
    const [r, g, b, a] = rgba(css.color)
    // The editor composites the 9% tint over its own background, keeping contrast
    // stable across selected text. Allow rounding when reading a canvas pixel.
    const surface = rgba(css.getPropertyValue('--varia-editor-background'))
    const tint = getComputedStyle(node, '::after')
    const fill = rgba(tint.clipPath !== 'none' ? tint.backgroundColor : css.backgroundColor)
    const soft = fill[3] === 255 && [r, g, b].every((channel, i) =>
      Math.abs(fill[i] - (surface[i] * 0.91 + channel * 0.09)) <= 1)
    return {
      size: parseFloat(css.fontSize), ink: [r, g, b], opacity: Math.round(a * 100 / 255),
      fill: !fill[3] ? 0 : soft ? 9 : Array.from(fill)
    }
  })
})

async function checkLabelStyles(page, complete) {
  const all = labels(page), { text, version, selections } = await snapshot(page)
  const base = await painted(all)
  expect(base).toMatchObject(complete.map(() => ({ size: 12, opacity: 85, fill: 9 })))
  expect(base[0]).toEqual(base[1])
  const variants = [
    ['brackets', 'brackets', '[tinyint]', '[varchar(64)]'],
    ['middleDot', 'middle-dot', '· tinyint', '· varchar(64)'],
    ['angleMarks', 'angle-marks', '⟨tinyint⟩', '⟨varchar(64)⟩'],
    ['plain', 'plain', 'tinyint', 'varchar(64)'],
    ['softFill', 'soft-fill', 'tinyint', 'varchar(64)']
  ]
  for (const [style, name, first, second] of variants) {
    await settings(page, { 'outputType.appearance.style': style })
    await expect(all).toHaveText([first, second, ...complete.slice(2)])
    const type = { ...base[0], fill: style === 'softFill' ? 9 : 0 }
    await expect.poll(() => painted(all)).toEqual([type, type, ...base.slice(2)])
    await captureEditor(page, 'style-' + name)
  }

  // Verify both size overrides before comparing alignment. Monaco can cap the larger one at line height.
  await settings(page, { 'outputType.appearance.fontSize': '11', 'ordinal.appearance.fontSize': '19' })
  await expect.poll(async () => {
    const [first, second, nullable, order] = await painted(all)
    const [a, b, , ordinal] = await positions(all)
    return first?.size === 11 && second?.size === 11 && nullable?.size === base[2].size &&
      order?.size > base[3].size && order.size <= 19 && linedUp(a, b, ordinal)
  }).toBe(true)
  await settings(page, { 'ordinal.appearance.fontSize': null })
  await settings(page, { 'outputType.appearance.fontSize': '15' })
  const larger = { ...base[0], size: 15 }
  await expect.poll(() => painted(all)).toEqual([larger, larger, ...base.slice(2)])
  await settings(page, { 'outputType.appearance.opacity': '100' })
  const opaque = { size: 15, opacity: 100, fill: 9 }
  await expect.poll(() => painted(all)).toMatchObject([opaque, opaque, ...base.slice(2)])
  const colors = { 'outputType.appearance.darkColor': accent.dark, 'outputType.appearance.lightColor': accent.light }
  await settings(page, colors)
  const dark = { ...opaque, ink: [255, 205, 128] }, light = { ...opaque, ink: [136, 72, 0] }
  await expect.poll(() => painted(all)).toEqual([dark, dark, ...base.slice(2)])
  const mixed = { 'nullability.appearance.style': 'middleDot', 'ordinal.appearance.style': 'angleMarks' }
  await settings(page, mixed)
  const mixedText = ['tinyint', 'varchar(64)', '· nullable', '⟨b⟩']
  await expect(all).toHaveText(mixedText)
  await expect.poll(() => painted(all)).toEqual([dark, dark, ...base.slice(2).map(item => ({ ...item, fill: 0 }))])
  await captureEditor(page, 'styles-dark')
  const theme = mode => page.evaluate(mode => window.varia.setThemePreference({ mode }), mode)
  const original = await page.evaluate(async () => (await window.varia.getThemeState()).value.preference.mode)
  try {
    expect(await theme('light')).toMatchObject({ ok: true, value: { active: { type: 'light' } } })
    await expect.poll(() => painted(all)).toMatchObject([light, light, { fill: 0 }, { fill: 0 }])
    await expect(all).toHaveText(mixedText)
    await captureEditor(page, 'styles-light')
  } finally {
    expect(await theme(original)).toMatchObject({ ok: true, value: { active: { type: 'dark' } } })
  }
  await settings(page, {
    ...resetKeys(colors), ...resetKeys(mixed),
    'outputType.appearance.fontSize': null, 'outputType.appearance.opacity': null, 'outputType.appearance.style': null
  })
  await expect(all).toHaveText(complete)
  await expect.poll(() => painted(all)).toEqual(base)
  expect(await snapshot(page)).toMatchObject({ text, version, selections })
}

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

async function configureAppearance(ui, capture) {
  const output = field => ui.control('outputType.appearance.' + field)
  await expect(ui.control('appearance.style')).toHaveValue('softFill')
  await expect(ui.hintKind).toHaveValue('outputType')
  await expect(ui.hintPreview('dark')).toHaveAttribute('data-style', 'softFill')
  await output('style').selectOption('angleMarks')
  await output('fontSize').selectOption('15')
  await output('opacity').selectOption('100')
  await output('lightColor').fill(accent.light)
  await output('darkColor').fill('#12')
  await expect(output('darkColor')).toHaveAttribute('aria-invalid', 'true')
  await output('darkColor').fill('#111111')
  await expect(ui.themePreview('Dark')).toContainText('Low contrast')
  await ui.appearance.scrollIntoViewIfNeeded()
  await capture('contrast')
  await output('darkColor').fill(accent.dark)
  await expect(ui.appearance).not.toContainText('Low contrast')
  for (const type of ['dark', 'light']) {
    await expect(ui.hintPreview(type)).toHaveText('⟨tinyint⟩')
    await expect(ui.hintPreview(type)).toHaveCSS('font-size', '15px')
  }
  await expect.poll(() => painted(ui.hintPreview('dark'))).toMatchObject([{ ink: [255, 205, 128] }])
  await expect.poll(() => painted(ui.hintPreview('light'))).toMatchObject([{ ink: [136, 72, 0] }])
  await capture('colors')
  await ui.button('Apply').click()
  await expect(ui.dialog).toContainText('Changes applied')
  await ui.hintKind.selectOption('viewResults')
  await ui.control('viewResults.appearance.style').selectOption('middleDot')
  await expect(ui.hintPreview('light')).toHaveText('· View Retained Results')
  await ui.hintKind.selectOption('outputType')
  await expect(output('darkColor')).toHaveValue(accent.dark)
  await ui.button('Reset Appearance for Output Type').click()
  for (const field of ['style', 'fontSize', 'opacity']) await expect(output(field)).toHaveValue('inherit')
  for (const field of ['darkColor', 'lightColor']) await expect(output(field)).toHaveValue('')
  await expect(ui.hintPreview('dark')).toHaveAttribute('data-style', 'softFill')
  await ui.hintKind.selectOption('viewResults')
  await expect(ui.hintPreview('dark')).toHaveText('· View Retained Results')
  await ui.button('Reset Appearance for View Results').click()
  await ui.hintKind.selectOption('outputType')
}

async function configure(page, application, failures) {
  await palette(page, 'Configure Query Hint…')
  await option(page, 'Output Type').click()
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
  await expect(mode).toHaveAttribute('aria-description', /SQL Server · Always \(per-hint setting\)/)
  await capture('inline')
  for (const [control, name] of [['starCount.duplicates', 'star-count'], ['starPreview.maxColumns', 'star-preview'], ['starAction.qualified', 'star-action']]) {
    await ui.control(control).focus()
    await expect(ui.control(control)).toBeInViewport()
    await capture(name)
  }
  await ui.button('Reset Hint for Output Type including provider overrides').click()
  await expect(mode).toHaveValue('inherit')
  await expect(ui.control('nullability.origin')).toBeChecked()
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
  await ui.control('implicitConversion.lossy').focus()
  await capture('implicit-conversion')
  await expect(ui.control('narrowing.priority')).toHaveValue('75')
  await ui.control('narrowing.explicitCasts').focus()
  await capture('narrowing')
  await ui.control('insertTarget.rows').focus()
  await capture('insert-target')
  await ui.control('setMapping.positions').focus()
  await capture('set-mapping')
  for (const [control, name] of [['lineage.source', 'lineage'], ['argument.literalsOnly', 'argument'],
    ['relationship.keyName', 'relationship'], ['partialKey.missing', 'partial-key']]) {
    await ui.control(control).focus()
    await expect(ui.control(control)).toBeInViewport()
    await capture(name)
  }

  await move('sqlserver', 'SQL Server overrides')
  await ui.control('trace.sqlserver.mode').selectOption('always')
  await move('trace', 'Tracing')
  await ui.control('trace.trigger').selectOption('command')
  await ui.button('Reset Hint for Trace Column References including provider overrides').click()
  await expect(ui.control('trace.trigger')).toHaveValue('caret')
  await capture('tracing')
  await ui.control('trace.navigation').focus()
  await capture('tracing-navigation')

  await move('statement', 'Statements')
  await ui.control('cteReferences.list').focus()
  await capture('statement-cte')
  await ui.control('tempReads.countBy').focus()
  await capture('statement-temp')
  for (const id of ['objectKind', 'objectColumns', 'objectIndexes', 'objectPeek'])
    await expect(ui.control(id + '.qualification')).toHaveValue('alias')
  await ui.control('objectPeek.tables').focus()
  await capture('statement-object')
  await ui.control('describeSchema.inline').focus()
  await capture('describe')
  await ui.control('scanBytes.unit').focus()
  await capture('estimate')
  await ui.control('lastRun.relative').focus()
  await capture('last-run')
  await ui.control('viewResults.truncated').focus()
  await capture('view-results')
  await ui.control('viewHistory.includeBatch').focus()
  await expect(ui.control('viewHistory.includeBatch')).not.toBeChecked()
  await capture('view-history')
  await ui.control('viewPlan.kind').focus()
  await expect(ui.control('viewPlan.kind')).toHaveValue('both')
  await capture('view-plan')
  await expect(ui.control('viewPlan.showJobId')).not.toBeChecked()
  await ui.control('viewPlan.showJobId').focus()
  await capture('bigquery-plan')

  await expect(ui.control('run.mode')).toHaveValue('onDemand')
  await expect(ui.control('run.readsOnly')).toBeChecked()
  await expect(ui.control('run.review')).toHaveValue('detailed')
  const runLabel = ui.control('run.label')
  await expect(runLabel).toHaveValue('statement')
  await runLabel.selectOption('kind')
  await runLabel.evaluate(element => element.scrollIntoView({ block: 'center' }))
  await runLabel.focus()
  await capture('run')
  await runLabel.selectOption('statement')
  await ui.control('ctePreview.rows').scrollIntoViewIfNeeded()
  await expect(ui.control('ctePreview.mode')).toHaveValue('onDemand')
  await expect(ui.control('ctePreview.rows')).toHaveValue('100')
  await expect(ui.control('ctePreview.detail')).toHaveValue('detailed')
  await ui.control('ctePreview.rows').focus()
  await capture('cte-preview')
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
  await configureAppearance(ui, capture)
  await expect(ui.control('appearance.maxWidth')).toHaveValue('400')
  await expect(ui.control('appearance.objectSite')).toHaveValue('source')
  const align = ui.control('appearance.align')
  await expect(align).toHaveValue('statement')
  await align.selectOption('off')
  await expect(ui.control('appearance.maxGap')).toHaveCount(0)
  for (const mode of ['projection', 'editor', 'statement']) {
    await align.selectOption(mode)
    await expect(ui.control('appearance.maxGap')).toBeEnabled()
  }
  await ui.control('appearance.labels').fill('1')
  await expect(ui.control('appearance.opacity')).toHaveAttribute('min', '70')
  await capture('appearance')

  await move('sqlserver', 'SQL Server overrides')
  await expect(ui.control('trace.sqlserver.mode')).toHaveValue('inherit')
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
  await ui.control('viewPlan.bigquery.mode').focus()
  await capture('bigquery-plan-override')

  await move('general', 'General')
  await ui.control('hold').selectOption('ctrlAlt')
  await ui.control('maxItems').fill('1500')
  await capture('general')
  await ui.preset.selectOption('exploreSchema')
  await expect(ui.preview).toContainText('Current statement')
  await ui.preview.scrollIntoViewIfNeeded()
  await capture('preset-preview')
  await ui.button('Use Preset').click()
  await expect(ui.button('Undo Preset')).toBeEnabled()
  await ui.button('Undo Preset').click()
  await expect(ui.preview).toContainText('Current statement')
  await ui.preset.selectOption('quiet')
  await expect(ui.preview).toContainText('On demand')
  await ui.button('Use Preset').click()
  await ui.search.fill('CodeLens')
  await expect(ui.heading).toContainText('Search')
  await capture('search')
  await ui.search.fill('cost-hygiene')
  await expect(ui.dialog.getByRole('switch', { name: 'Show free cost-hygiene hints while editing', exact: true })).toBeChecked()
  await capture('bigquery-wide-table')
  await ui.search.fill('')
  await ui.modified.click()
  await expect(ui.control('outputType.mode')).toHaveValue('onDemand')
  await capture('modified')
  await ui.modified.click()
  await move('general', 'General')

  // Race a real write in the owning window against this draft. Preserve the other unsaved changes.
  await settings(page, { maxItems: 1600 })
  await ui.button('Apply').click()
  await expect(ui.conflict).toContainText('Maximum Items to Display')
  await capture('conflict')
  await ui.button('Use saved values').click()
  await expect(ui.control('maxItems')).toHaveValue('1600')
  await clickToClose(ui.button('OK'))
  await dialogClosed(view, 'Options')
  await page.bringToFront()
  await editorTextbox(page).focus()
}

async function checkCtePreview(page, mod, languageCalls, provider, connectionId) {
  const before = await activity(languageCalls)
  const source = cteInput(provider), big = provider === 'bigquery'
  const previous = (await languageCalls('query.execute')).at(-1).params
  await settings(page, { enabled: true, 'run.mode': 'off', 'ctePreview.mode': 'always', 'ctePreview.rows': 7,
    'ctePreview.review': 'compact' })
  await pasteScript(page, mod, source)
  await page.keyboard.press('Escape')
  await page.keyboard.press(editorDocumentKeys.top)
  const actions = queryHintActions(page)
  const chosen = actions.filter({ hasText: 'Preview CTE prices' })
  for (const name of ['basis', 'remote_prices', 'prices']) {
    const label = actions.filter({ hasText: 'Preview CTE ' + name })
    await expect(label).toHaveText('Preview CTE ' + name + ' · up to 7 rows')
    await expect(label).toBeInViewport({ ratio: 1 })
  }
  await captureEditor(page, provider + '-cte', 330)
  const modal = name => page.getByRole('dialog', { name: 'Preview CTE ' + name, exact: true })
  await actions.filter({ hasText: 'Preview CTE remote_prices' }).click()
  await expect(modal('remote_prices').getByLabel('SQL preview')).toContainText('store_prices')
  await expect(modal('remote_prices').getByRole('button', { name: 'Run Preview' })).toHaveCount(0)
  await modal('remote_prices').screenshot({ path: imagePath(provider + '-cte-inspect') })
  await modal('remote_prices').getByRole('button', { name: 'Close' }).click()

  const dialog = modal('prices')
  await chosen.click()
  const submitted = await dialog.getByLabel('SQL to execute').textContent()
  expect(submitted.replaceAll('\r\n', '\n')).toBe(cteOutput(provider))
  await dialog.screenshot({ path: imagePath(provider + '-cte-compact') })
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await settings(page, { 'ctePreview.review': 'detailed', 'ctePreview.detail': 'brief', 'ctePreview.mode': 'smart' })
  await editorTextbox(page).focus()
  await page.keyboard.press(editorDocumentKeys.top)
  // Inside the SELECT, away from the clickable hint.
  const line = source.split('\n').findIndex(value => value.includes('FROM basis'))
  for (let i = 0; i < line; i++) await page.keyboard.press('ArrowDown')
  // Smart visibility proves the caret has reached this definition before the
  // command palette takes its snapshot of enabled commands.
  await expect(chosen).toHaveText('Preview CTE prices')
  // Palette dispatch must preserve the temporary reveal through the command's
  // final eligibility check, even when this action exists only on demand.
  await settings(page, { 'ctePreview.mode': 'onDemand' })
  await expect(chosen).toHaveCount(0)
  await palette(page, 'Show Query Hints Now')
  await expect(chosen).toHaveText('Preview CTE prices')
  await palette(page, 'Preview CTE at Caret')
  await expect(dialog.getByLabel('SQL to execute')).toHaveText(cteOutput(provider))
  await expect(dialog).toContainText('2 definitions')
  if (provider === 'bigquery') await expect(dialog).toContainText('does not cap BigQuery charges')
  await dialog.screenshot({ path: imagePath(provider + '-cte-expanded') })
  expect(await activity(languageCalls)).toEqual(before)

  await dialog.getByRole('button', { name: 'Run Preview' }).click()
  await expect(gridCell(resultGrid(page), 0, 0)).toHaveText('24')
  const calls = (await languageCalls('query.execute')).slice(before[0])
  expect(calls).toHaveLength(1)
  const { params } = calls[0]
  expect(params).toMatchObject({ connectionId, sessionId: previous.sessionId, readOnly: true, startLine: 1,
    runHints: { guarded: true, schema: false, session: 'reuse', contextEpoch: expect.any(String) } })
  if (previous.runHints.contextEpoch) expect(params.runHints.contextEpoch).toBe(previous.runHints.contextEpoch)
  expect(params.lineMap).toBeUndefined()
  expect(params.noSession).toBeUndefined()
  expect(params.sql.replaceAll('\r\n', '\n')).toBe(cteOutput(provider))
  expect(params.preview).toBeUndefined()
  expect(params.allowDeclareInReadOnly).toBeUndefined()
  expect(await activity(languageCalls)).toEqual([before[0] + 1, before[1], before[2], before[3] + Number(big)])
  if (big) {
    const estimate = (await languageCalls('bigquery.dryRun')).at(-1).params
    expect(estimate).toMatchObject({ connectionId, sessionId: params.sessionId, sql: params.sql, hintEvidence: 'execute' })
    expect(estimate.lineMap).toBeUndefined()
    expect(params.runHints.estimateEpoch).toBe('c'.repeat(64))
  }
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(source)
  await page.screenshot({ path: imagePath(provider + '-cte-results') })
  await hideOutput(page).click()
  await expect(outputPane(page)).toBeHidden()

  // A second explicit preview has a located error on its generated wrapper. Line 5 in
  // the editor belongs to a different definition and must never become its target.
  const generated = cteOutput(provider, 'basis')
  await settings(page, { 'ctePreview.mode': 'always' })
  await actions.filter({ hasText: 'Preview CTE basis' }).click()
  const failure = modal('basis')
  await expect(failure.getByLabel('SQL to execute')).toHaveText(generated)
  await failure.getByRole('button', { name: 'Run Preview', exact: true }).click()
  await expect(failure).toBeHidden()
  const jump = messages(page).getByRole('button', { name: 'Go to Line 5', exact: true })
  await expect(jump).toBeEnabled()
  const retry = (await languageCalls('query.execute')).at(-1).params
  expect(retry.sql.replaceAll('\r\n', '\n')).toBe(generated)
  expect(retry).toMatchObject({ connectionId, sessionId: params.sessionId, readOnly: true, startLine: 1,
    runHints: { guarded: true, session: 'reuse', contextEpoch: params.runHints.contextEpoch } })
  if (big) expect((await languageCalls('bigquery.dryRun')).at(-1).params).toMatchObject({
    connectionId, sessionId: params.sessionId, sql: retry.sql, hintEvidence: 'execute'
  })
  const { text, version, selections } = await snapshot(page)
  await jump.click()
  await expect(failure).toContainText('Generated preview · line 5')
  const highlighted = failure.getByLabel('SQL preview')
  await expect(highlighted).toHaveText(generated)
  await expect(highlighted.getByText(generated.split('\n')[4], { exact: true })).toBeVisible()
  await expect(failure.getByRole('button', { name: 'Run Preview' })).toHaveCount(0)
  await failure.screenshot({ path: imagePath(provider + '-cte-line') })
  await failure.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(failure).toBeHidden()
  expect(await snapshot(page)).toMatchObject({ text, version, selections })
  expect(await activity(languageCalls)).toEqual([before[0] + 2, before[1], before[2], before[3] + 2 * Number(big)])
  await hideOutput(page).click()
  await expect(outputPane(page)).toBeHidden()
  await settings(page, { enabled: false, 'run.mode': null, 'ctePreview.mode': null, 'ctePreview.rows': null, 'ctePreview.detail': null,
    'ctePreview.review': null })
  await expect(actions).toHaveCount(0)
  console.log('Query hints: ' + provider + ' CTE inspection and separate read-only execution passed.')
}
async function checkRunReview(page, mod, languageCalls, provider, connectionId) {
  const before = await activity(languageCalls)
  const script = hintWrite + '\nSELECT 42'
  await settings(page, { enabled: true, 'ctePreview.mode': 'off', 'run.mode': 'always', 'run.label': 'kind', 'run.readsOnly': true })
  await pasteScript(page, mod, script)
  await page.keyboard.press('Escape')
  await page.keyboard.press(editorDocumentKeys.top)
  const actions = queryHintActions(page)
  await expect(actions).toHaveText(['Run SELECT'])
  await settings(page, { 'run.readsOnly': false })
  await expect(actions).toHaveText(['Run DELETE', 'Run SELECT'])
  await captureEditor(page, provider + '-run-statement')
  for (const [mode, kind, statement, line] of [['detailed', 'SELECT', 'SELECT 42', 2], ['compact', 'DELETE', hintWrite, 1]]) {
    await settings(page, { 'run.review': mode })
    await actions.filter({ hasText: 'Run ' + kind }).click()
    const { dialog, target, sql } = queryRunReview(page, kind)
    await expect(dialog).toBeVisible()
    await expect(target).toHaveCSS('white-space', 'pre-wrap')
    await expect(sql).toHaveText(statement)
    expect((await languageCalls('language.resolveStatement')).at(-1).params).toMatchObject({ line, column: 1, mode: 'execute' })
    await dialog.screenshot({ path: imagePath(provider + '-review-' + mode) })
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  }
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+A`)
  await expect(actions).toHaveCount(0)
  expect(await activity(languageCalls)).toEqual(before)
  await checkApprovedRun(page, mod, languageCalls, provider, connectionId)
  await settings(page, { 'ctePreview.mode': null, 'run.readsOnly': null, 'run.review': null, 'run.label': null, 'run.mode': null })
  await pasteScript(page, mod, hintSamples[provider])
  await page.keyboard.press('Escape')
}

async function checkApprovedRun(page, mod, languageCalls, provider, connectionId) {
  const big = provider === 'bigquery', sql = hintRead[provider]
  const [runs, multi, hydrations, estimates] = await activity(languageCalls)
  const lineMap = [{ effectiveStartLine: 1, sourceStartLine: 2, lineCount: 1 }]
  await settings(page, { 'run.review': 'detailed', 'run.readsOnly': !big })
  await pasteScript(page, mod, hintWrite + '\n' + sql)
  await page.keyboard.press('Escape')
  // Leave the caret on the write. Dispatch must use the clicked read on line two.
  await page.keyboard.press(editorDocumentKeys.top)
  const action = queryHintActions(page).filter({ hasText: 'Run SELECT' })
  const review = queryRunReview(page, 'SELECT')
  const { text, version } = await snapshot(page)
  await action.click()
  await expect(review.sql).toHaveText(sql)
  await expect(review.dialog).toContainText('Line 2, column 1')
  expect((await languageCalls('language.classifySafety')).at(-1).params).toMatchObject({ sql, dialect: provider, connectionId, startLine: 2 })
  expect(await languageCalls('query.execute')).toHaveLength(runs)
  await review.approve.click()
  await expect(review.dialog).toBeHidden()
  let estimate
  if (big) {
    const cost = queryRunCost(page)
    await expect(cost.dialog).toContainText('5.00 GiB')
    await expect(cost.dialog).toContainText('1.00 GiB threshold')
    const requests = (await languageCalls('bigquery.dryRun')).slice(estimates)
    expect(requests).toHaveLength(1)
    estimate = requests[0].params
    expect(estimate).toMatchObject({ sql, connectionId, hintEvidence: 'execute', lineMap })
    expect(await languageCalls('query.execute')).toHaveLength(runs)
    await cost.dialog.screenshot({ path: imagePath('bigquery-run-cost') })
    await cost.approve.click()
    await expect(cost.dialog).toBeHidden()
  }
  await expect(gridCell(resultGrid(page), 0, 0)).toHaveText(big ? '17' : '42')
  await expect(action).toBeVisible()
  expect(await activity(languageCalls)).toEqual([runs + 1, multi, hydrations, estimates + Number(big)])
  const sent = (await languageCalls('query.execute')).at(-1).params
  expect(sent).toMatchObject({ connectionId, sql, startLine: 2, lineMap,
    runHints: { guarded: true, session: 'initial', schema: false } })
  if (big) {
    expect(sent.sessionId).toBe(estimate.sessionId)
    expect(sent.runHints.estimateEpoch).toBe('b'.repeat(64))
  } else expect(sent.database).toBe('AppData')
  expect(await snapshot(page)).toMatchObject({ text, version })
  await page.screenshot({ path: imagePath(provider + '-run-approved') })
  await hideOutput(page).click()
  await expect(outputPane(page)).toBeHidden()
}

async function checkRunHints(page, mod, languageCalls, provider, connectionId) {
  const big = provider === 'bigquery', original = hintSamples[provider]
  if (big) {
    // Isolate the execution estimate from automatic diagnostics. Leave the ordinary F5 checks on their own settings.
    const temporary = { 'textEditor.googleSql.dryRunDiagnostics': false, 'queryExecution.bigQuery.costThreshold': 1 }
    const saved = (await page.evaluate(() => window.varia.getSettings())).value.values
    const restore = Object.fromEntries(Object.keys(temporary).map(key => [key, saved[key]]))
    try {
      expect(await page.evaluate(patch => window.varia.updateSettings(patch), temporary)).toMatchObject({ ok: true })
      await checkRunReview(page, mod, languageCalls, provider, connectionId)
    } finally {
      expect(await page.evaluate(patch => window.varia.updateSettings(patch), restore)).toMatchObject({ ok: true, value: { values: restore } })
    }
  } else await checkRunReview(page, mod, languageCalls, provider, connectionId)
  const actions = queryHintActions(page)
  const shows = text => actions.filter({ hasText: text })
  const runs = async () => (await languageCalls('query.execute')).length
  const before = await runs(), jobs = (await languageCalls('bigquery.jobs.get')).length
  const plans = (await languageCalls('bigquery.jobs.plan')).length
  const execute = async () => {
    await editorTextbox(page).focus()
    await page.keyboard.press('Escape')
    await page.keyboard.press('F5')
  }
  const hide = async () => {
    await hideOutput(page).click()
    await expect(outputPane(page)).toBeHidden()
  }
  // Keep the real labels and links visible on the smallest smoke desktop. Give
  // the long plan and job links slightly smaller type before dropping any detail.
  const narrow = (await editorSurface(page).boundingBox()).width < 1200
  const modes = {
    ...narrow ? { 'appearance.icons': false, 'duration.appearance.fontSize': '11',
      'viewJob.appearance.fontSize': '11', 'viewPlan.appearance.fontSize': '11' } : {},
    'lastRun.mode': 'always', 'duration.mode': 'always', 'rowCount.mode': 'always',
    'viewResults.mode': 'always', 'viewJob.mode': 'always', 'appearance.actionCap': 8,
    'viewHistory.mode': 'always', 'viewPlan.mode': big ? 'off' : 'always',
    ...big ? { 'viewPlan.showJobId': false } : {}
  }
  const recording = async enabled => expect(await page.evaluate(value =>
    window.varia.updateSettings({ 'environment.queryHistory.enabled': value }), enabled)).toMatchObject({ ok: true })
  // This smoke owns a disposable profile and uses only the synthetic SQL samples.
  const closeTab = () => page.keyboard.press(mod === 'Meta' ? 'Meta+W' : 'Control+F4')
  const openHistory = async (label, sql, name) => {
    await shows(label).click()
    const history = queryHintHistory(page)
    await expect(history.getByRole('heading', { level: 1, name: 'Query History', exact: true })).toHaveCSS('font-size', '15px')
    const status = history.getByRole('group', { name: 'Query History status', exact: true })
    const actions = history.getByRole('group', { name: 'Query History actions', exact: true })
    // Constrain just the document, as in a narrow split. No part of a count should be skipped between arrow steps.
    const before = await history.evaluate(panel => panel.style.maxWidth)
    try {
      for (const width of [240, 160]) {
        await history.evaluate((panel, width) => { panel.style.maxWidth = `${width}px` }, width)
        for (const verb of ['Pause Recording', 'Refresh', 'Clear History']) {
          await expect(actions.getByRole('button', { name: verb, exact: true })).toBeInViewport({ ratio: 1 })
        }
        const right = status.getByRole('button', { name: 'Scroll Query History status right' })
        await expect(right).toBeEnabled()
        const position = () => status.evaluate(row => {
          const view = [...row.children].find(child => getComputedStyle(child).overflowX === 'auto')
          return { offset: view.scrollLeft, width: view.clientWidth }
        })
        const left = status.getByRole('button', { name: 'Scroll Query History status left' })
        const start = await position()
        await right.click()
        const end = await position()
        expect(end.offset).toBeGreaterThan(start.offset)
        expect(end.offset).toBeLessThanOrEqual(start.offset + start.width - 32)
        await left.click()
        await expect(left).toBeDisabled()
      }
    } finally {
      await history.evaluate((panel, width) => { panel.style.maxWidth = width }, before)
    }
    await expect(history.getByRole('button', { name: 'Show All Entries' })).toBeVisible()
    const entries = history.getByRole('listbox', { name: 'Query history entries', exact: true })
    const selected = entries.getByRole('option', { selected: true })
    await expect(selected).toHaveCount(1)
    await expect(selected).toContainText(sql.replace(/\s+/g, ' '))
    await page.screenshot({ path: imagePath(provider + '-' + name) })
    await closeTab()
    await expect(history).toBeHidden()
    await recording(null)
    await expect(shows('View in Query History')).toHaveCount(0)
  }
  const openPlan = async kind => {
    const link = shows((kind === 'estimated' ? 'View Estimated Plan' : 'View Actual Plan') + ' · Batch 1, iteration 1')
    await expect(link).toBeVisible()
    await captureEditor(page, 'sqlserver-' + kind + '-link', 170, 1200)
    await link.click()
    const plans = queryHintPlanHistory(page)
    await expect(plans.getByRole('combobox', { name: 'Snapshot (Retained Plan)', exact: true })).toBeVisible()
    await expect(plans).toContainText(kind === 'estimated' ? 'Estimated plan request' : 'Completed Extended Events capture')
    await expect(planCanvas(plans).locator('canvas')).toBeVisible({ timeout: 15_000 })
    await expect(plans.getByText('Preparing execution plans…', { exact: true })).toBeHidden()
    await expect(plans).toContainText('Table Scan')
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
  await expect(shows('Elapsed 42 ms')).toBeVisible()
  await expect(shows('1 row returned')).toBeVisible()
  await expect(shows('View Retained Results')).toBeVisible()
  if (big) await expect(shows('View BigQuery Job')).toBeVisible()
  expect((await languageCalls('query.execute')).at(-1).params.runHints).toMatchObject({ session: 'reuse', schema: true })
  await hide()
  await expect(shows('View in Query History')).toBeVisible()
  await captureEditor(page, provider + '-last-run', 170, 1200)
  await openHistory('View in Query History', original, 'history')
  if (!big) {
    await openPlan('actual')
    await palette(page, 'Include Actual Execution Plan')
  }
  // On return, run links can precede the new language graph. Inspect only once
  // the projection is back so its arrival cannot retire an action-only picker.
  const observedType = big ? 'STRING' : 'varchar(96)'
  await expect(labels(page).filter({ hasText: observedType })).toBeVisible()
  await palette(page, 'Inspect Query Hints')
  await expect(option(page, observedType)).toContainText('Execution result')
  await quickInput(page).screenshot({ path: imagePath(provider + '-observed') })
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  const resultStyle = {
    'viewResults.appearance.style': 'brackets', 'viewResults.appearance.fontSize': '13',
    'viewResults.appearance.opacity': '100', 'viewResults.appearance.darkColor': accent.dark
  }
  const view = shows('View Retained Results')
  if (!big) {
    const analyzed = (await languageCalls('language.queryHints')).length
    await page.mouse.move(0, 0)
    await settings(page, resultStyle)
    await expect(view).toHaveText('[View Retained Results]')
    await expect(view).toHaveAccessibleName('View Retained Results')
    await expect.poll(() => painted(view)).toEqual([{ size: 13, ink: [255, 205, 128], opacity: 100, fill: 0 }])
    await expect(shows('Elapsed 42 ms')).toHaveText('Elapsed 42 ms')
    await captureEditor(page, 'style-action', 170, 1200)
    expect(await languageCalls('language.queryHints')).toHaveLength(analyzed)
  }
  await view.click()
  await expect(resultGrid(page)).toBeVisible()
  await page.screenshot({ path: imagePath(provider + '-view-results') })
  await hide()
  if (!big) {
    await settings(page, resetKeys(resultStyle))
    await expect(view).toHaveText('View Retained Results')
    await expect.poll(() => painted(view)).toMatchObject([{ size: 12, opacity: 85, fill: 9 }])
  }
  expect(await languageCalls('bigquery.jobs.get')).toHaveLength(jobs)
  if (big) {
    await shows('View BigQuery Job').click()
    await expect(queryHintJobDetails(page)).toContainText(hintJob.jobId)
    await expect(queryHintJobDetails(page)).toContainText('orders')
    await expect(gridCell(liveGrid(page, 'Jobs'), 0, 1)).toHaveText(hintJob.jobId)
    await page.screenshot({ path: imagePath('bigquery-view-job') })
    const lookups = (await languageCalls('bigquery.jobs.get')).slice(jobs)
    expect(lookups).toHaveLength(1)
    expect(lookups[0].params).toMatchObject({ jobId: hintJob.jobId, location: hintJob.location })
    await page.keyboard.press(mod === 'Meta' ? 'Meta+W' : 'Control+F4')
    await expect(queryHintJobDetails(page)).toBeHidden()
    await expect(shows('View Retained Results')).toBeVisible()
    await expect(shows('Check BigQuery Plan')).toHaveCount(0)

    // The statement link uses its own settings and a single metadata read, independent of Job History.
    const saved = (await page.evaluate(() => window.varia.getSettings())).value.values
    await settings(page, { 'viewJob.mode': 'off', 'viewPlan.mode': 'always', 'viewPlan.priority': 100 })
    await expect(shows('Check BigQuery Plan')).toBeVisible()
    await expect(shows('View BigQuery Job')).toHaveCount(0)
    await expect(shows('Check BigQuery Plan')).not.toContainText(hintJob.jobId)
    await captureEditor(page, 'bigquery-check-plan', 170, 1200)
    await settings(page, { 'viewPlan.showJobId': true, 'appearance.maxWidth': 500 })
    await expect(shows('Check BigQuery Plan')).toContainText(hintJob.jobId)
    await captureEditor(page, 'bigquery-plan-id', 170, 1200)
    expect(await languageCalls('bigquery.jobs.plan')).toHaveLength(plans)
    await shows('Check BigQuery Plan').click()
    await expect(queryHintPlan(page)).toContainText(hintJob.jobId)
    await expect(queryHintPlan(page)).toContainText('S00: Input')
    await expect(queryHintPlan(page)).toContainText('varia-fake.sales.orders')
    await queryHintPlan(page).screenshot({ path: imagePath('bigquery-view-plan') })
    const reads = (await languageCalls('bigquery.jobs.plan')).slice(plans)
    expect(reads).toHaveLength(1)
    expect(reads[0].params).toMatchObject({ connectionId, jobId: hintJob.jobId, location: hintJob.location, statement: 'SELECT', allUsers: false })
    expect(await languageCalls('bigquery.jobs.get')).toHaveLength(jobs + 1)
    await page.keyboard.press(mod === 'Meta' ? 'Meta+W' : 'Control+F4')
    await expect(queryHintPlan(page)).toBeHidden()
    // A second lookup has no stages. Never reopen the prior viewer from cache.
    await shows('Check BigQuery Plan').click()
    const unavailable = toasts(page).filter({ hasText: 'No execution plan is available for this BigQuery job.' })
    await expect(unavailable).toBeVisible()
    await expect(queryHintPlan(page)).toBeHidden()
    expect(await languageCalls('bigquery.jobs.plan')).toHaveLength(plans + 2)
    expect(await languageCalls('bigquery.jobs.get')).toHaveLength(jobs + 1)
    await page.screenshot({ path: imagePath('bigquery-plan-unavailable') })
    await unavailable.getByRole('button', { name: 'Dismiss notification', exact: true }).click()
    await settings(page, {
      'viewJob.mode': modes['viewJob.mode'], 'viewPlan.mode': 'off', 'viewPlan.showJobId': false,
      'viewPlan.priority': saved['textEditor.queryHints.viewPlan.priority'],
      'appearance.maxWidth': saved['textEditor.queryHints.appearance.maxWidth']
    })
    await expect(shows('Check BigQuery Plan')).toHaveCount(0)
    await expect(shows('View BigQuery Job')).toBeVisible()
    await expect(shows('View Retained Results')).toBeVisible()
  }
  // Revoking just the schema permission must not discard independent run facts or resurrect metadata.
  await settings(page, { resultSchema: false })
  if (!big) await expect(labels(page).filter({ hasText: 'varchar(64)' })).toBeVisible()
  await expect(shows('View Retained Results')).toBeVisible()
  await settings(page, { resultSchema: true })
  if (!big) await expect(labels(page).filter({ hasText: 'varchar(64)' })).toBeVisible()
  await pasteScript(page, mod, original + ' ')
  await expect(actions).toHaveCount(0)
  await pasteScript(page, mod, original)
  await expect(labels(page).first()).toBeVisible()
  await expect(actions).toHaveCount(0)
  expect(await runs()).toBe(before + 1)

  if (!big) {
    await pasteScript(page, mod, hintInsert)
    await execute()
    await expect(shows('1 row affected')).toBeVisible()
    await expect(shows('View Retained Results')).toHaveCount(0)
    await expect(shows('Elapsed 42 ms')).toBeVisible()
    await hide()
    await captureEditor(page, 'sqlserver-affected')
    await pasteScript(page, mod, original)
    const estimates = (await languageCalls('plans.estimate')).length
    await palette(page, 'Display Estimated Execution Plan')
    await expect(shows('View Estimated Plan · Batch 1, iteration 1')).toBeVisible()
    await expect(shows('Ran just now')).toHaveCount(0)
    await expect(shows('View Actual Plan')).toHaveCount(0)
    expect((await languageCalls('plans.estimate')).at(-1).params.observeScope).toBe(true)
    await openPlan('estimated')
    expect(await languageCalls('plans.estimate')).toHaveLength(estimates + 1)
    if (await outputPane(page).isVisible()) await hide()
  }
  // A script has a fourth whole-run action. On narrow desktops explicitly
  // exercise the brief duration and grid labels so no action is lost to overflow.
  const brief = big && narrow
  const resultLink = brief ? 'View Results' : 'View Retained Results'
  const batch = {
    ...brief ? { 'appearance.fontSize': 11, 'duration.detail': 'brief', 'viewResults.detail': 'brief' } : {},
    'duration.includeBatch': true, 'viewResults.includeBatch': true, 'viewHistory.includeBatch': true, 'viewJob.children': false,
    ...big ? { 'viewPlan.mode': 'always' } : {}
  }
  await recording(true)
  await settings(page, batch)
  await pasteScript(page, mod, hintBatch[provider])
  await execute()
  const group = big ? 'Script' : 'Batch'
  await expect(shows(group + (brief ? ' · 63 ms' : ' · Elapsed 63 ms'))).toBeVisible()
  await expect(shows('Result 1 · ' + resultLink)).toBeVisible()
  await expect(shows('Result 2 · ' + resultLink)).toBeVisible()
  await expect(shows('Ran just now')).toHaveCount(0)
  await hide()
  if (big) {
    await expect(shows('Script · View BigQuery Job')).toBeVisible()
    await expect(queryHintOverflow(page)).toHaveCount(0)
    await expect(shows('Check BigQuery Plan')).toHaveCount(0)
    await expect(shows('Result 1 · View BigQuery Job')).toHaveCount(0)
    await expect(shows('Result 2 · View BigQuery Job')).toHaveCount(0)
    await settings(page, { 'viewJob.children': true })
    await expect(shows('Result 1 · View BigQuery Job')).toBeVisible()
    await expect(shows('Result 2 · View BigQuery Job')).toBeVisible()
    await expect(queryHintOverflow(page)).toHaveCount(0)
    // Neither the script nor its children have an independently verified plan statement.
    await expect(shows('Check BigQuery Plan')).toHaveCount(0)
    expect(await languageCalls('bigquery.jobs.plan')).toHaveLength(plans + 2)
  }
  const historyLink = group + ' · View in Query History'
  await expect(shows(historyLink)).toBeVisible()
  await captureEditor(page, provider + '-batch', 170, big ? 1200 : 1000)
  await openHistory(historyLink, hintBatch[provider], 'batch-history')
  await shows(group + ' · ' + resultLink + ' (2)').click()
  await expect(quickInputRows(page)).toHaveCount(2)
  await quickInput(page).screenshot({ path: imagePath(provider + '-batch-grids') })
  await option(page, 'Result 1').click()
  await expect(resultTab(page, 'Result 1')).toHaveAttribute('aria-selected', 'true')
  await expect(gridCell(resultGrid(page, 'Result 1'), 0, 0)).toHaveText('10')
  await hide()
  await shows('Result 2 · ' + resultLink).click()
  await expect(resultTab(page, 'Result 2')).toHaveAttribute('aria-selected', 'true')
  await expect(gridCell(resultGrid(page, 'Result 2'), 0, 0)).toHaveText('20')
  await page.screenshot({ path: imagePath(provider + '-result-2') })
  await hide()
  if (big) {
    expect(await languageCalls('bigquery.jobs.get')).toHaveLength(jobs + 1)
    await shows('Result 2 · View BigQuery Job').click()
    await expect(queryHintJobDetails(page)).toContainText(scriptJob.jobId + '_2')
    await expect(queryHintJobDetails(page)).toContainText('returns')
    await expect(gridCell(liveGrid(page, 'Jobs'), 0, 1)).toHaveText(scriptJob.jobId + '_2')
    await page.screenshot({ path: imagePath('bigquery-child-job') })
    expect((await languageCalls('bigquery.jobs.get')).at(-1).params).toMatchObject({ jobId: scriptJob.jobId + '_2', location: 'US' })
    await page.keyboard.press(mod === 'Meta' ? 'Meta+W' : 'Control+F4')
    await expect(queryHintJobDetails(page)).toBeHidden()
    await shows('Script · View BigQuery Job').click()
    await expect(queryHintJobDetails(page)).toContainText(scriptJob.jobId)
    const grid = liveGrid(page, 'Jobs')
    await expect(gridCell(grid, 0, 1)).toHaveText('▸ ' + scriptJob.jobId)
    await queryHintJobStatements(page, 'Show').click()
    await expect(queryHintJobStatements(page, 'Hide')).toBeVisible()
    await expect(gridCell(grid, 0, 1)).toHaveText('▾ ' + scriptJob.jobId)
    await expect(gridCell(grid, 1, 1)).toHaveText('↳ ' + scriptJob.jobId + '_1')
    await expect(gridCell(grid, 2, 1)).toHaveText('↳ ' + scriptJob.jobId + '_2')
    // The first sample sized Job ID for the parent alone. Fit it again so both suffixes are visible.
    const header = await grid.getByRole('columnheader', { name: 'Job ID', exact: true }).boundingBox()
    await page.mouse.dblclick(header.x + header.width - 1, header.y + header.height / 2)
    await page.mouse.move(0, 0)
    for (const row of [1, 2]) {
      await expect.poll(() => gridCell(grid, row, 1).evaluate(cell => cell.scrollWidth <= cell.clientWidth)).toBe(true)
    }
    await page.screenshot({ path: imagePath('bigquery-script-statements') })
    await queryHintJobStatements(page, 'Hide').click()
    await expect(gridCell(grid, 0, 1)).toHaveText('▸ ' + scriptJob.jobId)
    await expect(gridCell(grid, 1, 1)).toHaveCount(0)
    await page.keyboard.press(mod === 'Meta' ? 'Meta+W' : 'Control+F4')
    await expect(queryHintJobDetails(page)).toBeHidden()
    expect(await languageCalls('bigquery.jobs.plan')).toHaveLength(plans + 2)
  }
  await settings(page, { enabled: false, resultSchema: null, ...Object.fromEntries(Object.keys({ ...modes, ...batch }).map(key => [key, null])) })
  await expect(actions).toHaveCount(0)
  await expect(labels(page)).toHaveCount(0)
  await pasteScript(page, mod, original)
  expect(await runs()).toBe(before + (big ? 2 : 3))
  if (big) {
    // A verified SELECT can have an exact row total and still omit columns.
    await pasteScript(page, mod, hintSamples.clipped)
    await settings(page, { enabled: true, 'rowCount.mode': 'always', 'viewResults.mode': 'always',
      'rowCount.truncated': true, 'viewResults.truncated': true, 'viewJob.mode': 'off', 'viewPlan.mode': 'off' })
    await execute()
    await expect(resultGrid(page)).toBeVisible()
    await expect(shows('1 row returned · truncated')).toBeVisible()
    const clipped = shows('View Retained Results · truncated')
    await expect(clipped).toHaveAttribute('aria-description', /columns omitted/)
    await hide()
    await captureEditor(page, 'bigquery-truncated', 150, 960)
    await settings(page, { 'rowCount.truncated': false })
    await expect(shows('1 row returned')).toHaveCount(0)
    await expect(clipped).toBeVisible()
    await palette(page, 'Inspect Query Hints')
    await expect(option(page, 'View Retained Results · truncated')).toContainText('columns omitted')
    await quickInput(page).screenshot({ path: imagePath('bigquery-omitted-columns') })
    await page.keyboard.press('Escape')
    await expect(quickInput(page)).toBeHidden()
    expect(await runs()).toBe(before + 3)
    await settings(page, { enabled: false, 'rowCount.mode': null, 'rowCount.truncated': null,
      'viewResults.mode': null, 'viewResults.truncated': null, 'viewJob.mode': null, 'viewPlan.mode': null })
    await pasteScript(page, mod, original)
  }
  console.log('Query hints: ' + provider + ' execution metadata, timing, rows, navigation and invalidation passed.')
}

async function checkInspection(page, mod, languageCalls, provider) {
  const sql = provider === 'sqlserver'
  const script = inspectionSample(provider)
  await pasteScript(page, mod, script)
  await page.keyboard.press('Escape')
  await page.keyboard.press(editorDocumentKeys.top)
  const stage = sql ? '#stage' : 'stage', table = (sql ? 'Orders' : 'orders') + ' AS o'
  const atLine = async (button, keyword) => {
    const line = script.split('\n').findIndex(row => row.startsWith(keyword + ' ')) + 1
    expect(line).toBeGreaterThan(0)
    await expect(button).toHaveAttribute('aria-description', new RegExp('^Line ' + line + ', '))
    // Check the painted position independently of the accessible location.
    const sqlLine = editorLines(page).filter({ hasText: keyword })
    await expect.poll(async () => {
      const [hint, row] = await Promise.all([button.boundingBox(), sqlLine.boundingBox()])
      if (!hint || !row) return false
      const center = hint.y + hint.height / 2
      return center >= row.y && center < row.y + row.height
    }).toBe(true)
  }
  const cases = [
    ['cteColumns', 'sales · 1 column'], ['cteReferences', 'sales · 1 reference'], ['cteSchema', 'sales · View Schema'],
    ['tempColumns', stage + ' · 1 column'], ['tempReads', stage + ' · 1 read statement'],
    ['tempWrites', stage + ' · 1 write statement'], ['tempSchema', stage + ' · View Schema'],
    ['objectKind', table + ' · table'], ['objectColumns', table + ' · 4 columns'],
    ...sql ? [['objectIndexes', table + ' · 2 indexes']] : [], ['objectPeek', 'Peek ' + table]
  ]
  const modeKey = id => [id, 'mode'].join('.')
  const modes = Object.fromEntries(cases.map(([id]) => [modeKey(id), 'onDemand']))
  const definitions = (await languageCalls('language.definition')).length
  const peeks = (await languageCalls('explorer.peek')).length
  for (const [id, label] of cases) {
    await settings(page, { enabled: true, defaultMode: 'off', ...modes, [modeKey(id)]: 'always' })
    const button = queryHintActions(page)
    await expect(button).toHaveText([label])
    await expect(labels(page)).toHaveCount(0)
    if (id.startsWith('object')) {
      await atLine(button, 'JOIN')
      if (id === 'objectPeek') {
        await settings(page, { 'appearance.objectSite': 'statement' })
        await expect(button).toHaveText([label])
        await atLine(button, 'WITH')
        await settings(page, { 'appearance.objectSite': null })
        await expect(button).toHaveText([label])
        await atLine(button, 'JOIN')
      }
    }
    expect((await languageCalls('language.queryHints')).at(-1).params.families).toEqual([id])
    const file = (sql ? '' : 'bigquery-') + id.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())
    const box = await editorSurface(page).boundingBox()
    await page.screenshot({ path: imagePath(file), clip: { ...box, width: Math.min(box.width, 800), height: Math.min(box.height, 230) } })
    if (id === 'cteReferences' || id === 'tempReads' || id === 'tempWrites') {
      const reference = id === 'cteReferences' ? 'FROM sales' : id === 'tempReads' ? 'FROM ' + stage : 'INSERT INTO ' + stage
      const line = script.split('\n').findIndex(row => row.includes(reference)) + 1
      expect(line).toBeGreaterThan(0)
      await button.click()
      await expect(quickInputRows(page)).toContainText([`Line ${line}, column`])
      await quickInput(page).screenshot({ path: imagePath(file + '-list') })
      await page.keyboard.press('Enter')
      await expect.poll(async () => (await snapshot(page)).selections[0]).toMatchObject({ positionLineNumber: line })
    } else if (id === 'cteSchema' || id === 'tempSchema') {
      await palette(page, 'Inspect Query Hints')
      await option(page, label).click()
      await expect(quickInputRows(page)).toContainText([sql ? '1. id · int' : '1. id · INT64'])
      await quickInput(page).screenshot({ path: imagePath(file + '-list') })
      await page.keyboard.press('Escape')
    } else if (sql && id === 'objectPeek') {
      expect(await languageCalls('explorer.peek')).toHaveLength(peeks)
      await button.click()
      const card = peekCard(page, 'dbo.Orders')
      await expect(card).toBeVisible()
      await expect.poll(async () => (await languageCalls('explorer.peek')).at(-1)?.params.target)
        .toMatchObject({ kind: 'table', database: 'AppData', schema: 'dbo', name: 'Orders' })
      await page.screenshot({ path: imagePath('object-peek-card') })
      await page.keyboard.press('Escape')
      await expect(card).toBeHidden()
    }
    expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(script)
  }
  expect(await languageCalls('language.definition')).toHaveLength(definitions)
  await settings(page, { enabled: false, defaultMode: 'statement', ...inspectionOff })
  await expect(queryHintActions(page)).toHaveCount(0)
}

async function checkConversions(page, mod, provider, languageCalls) {
  const google = provider === 'bigquery'
  const sql = conversionSql[provider]
  const predicate = google ? 'Implicit predicate · INT64 → NUMERIC' : 'Implicit predicate · smallint → int'
  const write = 'Implicit write · varchar(12) → varchar(3)'
  const risk = google ? 'Too long · STRING → STRING(3) · characters' : 'Width risk · varchar(12) → varchar(3) · bytes'
  await pasteScript(page, mod, sql)
  await page.keyboard.press('Escape')
  await settings(page, { enabled: true, defaultMode: 'off', 'implicitConversion.mode': 'always',
    'narrowing.mode': 'off', 'appearance.maxWidth': 490 })
  await expect(labels(page)).toHaveText(google ? [predicate] : [write, predicate])
  if (google) expect((await languageCalls('language.queryHints')).at(-1).params.families).toEqual(['implicitConversion'])
  await captureEditor(page, provider + '-implicit-conversion')
  await settings(page, { 'implicitConversion.predicates': false, 'implicitConversion.writes': false })
  await expect(labels(page)).toHaveCount(0)
  await settings(page, { 'implicitConversion.mode': 'off', 'narrowing.mode': 'always' })
  await expect(labels(page)).toHaveText([risk])
  await captureEditor(page, provider + '-narrowing')
  await palette(page, 'Inspect Query Hints')
  await expect(quickInputRows(page)).toContainText(google ? 'exceeds the write limit' : 'shortened or rejected')
  await quickInput(page).screenshot({ path: imagePath(provider + '-narrowing-inspector') })
  await page.keyboard.press('Escape')
  if (google) {
    await settings(page, { 'narrowing.certain': false })
    await expect(labels(page)).toHaveCount(0)
  } else {
    await settings(page, { 'narrowing.explicitCasts': true, 'narrowing.potential': false })
    await expect(labels(page)).toHaveText(['Too long · varchar(4) → varchar(2) · bytes'])
    await captureEditor(page, 'explicit-cast-overflow')
    await settings(page, { 'narrowing.explicitCasts': false, 'narrowing.potential': true,
      'implicitConversion.writes': true, 'implicitConversion.mode': 'always', 'appearance.labels': 2 })
    await expect(labels(page)).toHaveText([risk, 'Implicit write'])
    await captureEditor(page, 'conversion-shared-operand')
    await settings(page, { 'appearance.labels': 1, 'implicitConversion.priority': 90 })
    await expect(labels(page)).toHaveText([write])
    await expect(queryHintOverflow(page)).toBeVisible()
    await expect(queryHintOverflow(page)).toHaveText('+1')
    await captureEditor(page, 'conversion-priority')
  }
  await settings(page, { localInference: false })
  await expect(labels(page)).toHaveCount(0)
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(sql)
  await settings(page, { enabled: !google, defaultMode: 'statement', 'implicitConversion.mode': null, 'narrowing.mode': null,
    'implicitConversion.predicates': null, 'implicitConversion.writes': null, 'implicitConversion.priority': null,
    'narrowing.explicitCasts': null, 'narrowing.potential': null, 'narrowing.certain': null, localInference: null,
    'appearance.labels': null, 'appearance.maxWidth': null })
}

async function checkFocusedInspection(page, mod, languageCalls) {
  await pasteScript(page, mod, hintSamples.capped)
  await page.keyboard.press('Escape')
  await page.keyboard.press(editorDocumentKeys.top)
  const { text, version } = await snapshot(page)
  const requests = async () => (await languageCalls('language.queryHints')).map(call => call.params).filter(params => params.text === text)
  const firstHint = () => expect.poll(async () => (await labels(page).allTextContents()).join('')).toContain('tinyint')
  await settings(page, { 'outputType.mode': 'statement' })
  await firstHint()
  const initial = await requests()
  expect(initial).toHaveLength(1)
  expect(initial[0]).toMatchObject({ version, families: ['outputType'] })
  expect(initial[0].focus).toBeUndefined()

  // Wait for the ordinary caret repaint before explicitly inspecting the later statement.
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await expect(labels(page)).toHaveCount(0)
  await expect.poll(async () => (await snapshot(page)).selections[0]).toMatchObject({ positionLineNumber: 3, positionColumn: 9 })
  expect(await requests()).toEqual(initial)
  await palette(page, 'Inspect Query Hints')
  await expect(option(page, 'varchar(64)')).toContainText('Line 3, column 9 · Indexed column')
  await expect(quickInputRows(page)).toHaveCount(1)
  const start = text.lastIndexOf('SELECT b') + 'SELECT '.length
  const focused = await requests()
  expect(focused).toEqual([initial[0], { ...initial[0], requestId: expect.any(String), focus: { start, end: start + 1 } }])
  expect(focused[1].requestId).not.toBe(initial[0].requestId)
  await quickInput(page).screenshot({ path: imagePath('inspect-focused') })
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  await page.keyboard.press(editorDocumentKeys.top)
  await firstHint()
  expect(await requests()).toEqual(focused)
  await settings(page, { 'outputType.mode': null })
  await expect(labels(page)).toHaveCount(0)
}

async function checkInference(page, mod) {
  await settings(page, {
    defaultMode: 'off', 'outputType.mode': 'always', 'nullability.mode': 'always',
    'outputType.direct': false, 'outputType.computed': true, 'outputType.aggregates': true, 'outputType.windows': true
  })
  await pasteScript(page, mod, inferenceSample)
  await page.keyboard.press('Escape')
  const extended = 'nullable · source not null'
  await expect(labels(page)).toHaveText(['decimal(23,6)', 'decimal(38,2)', 'bigint', extended])
  const box = await editorSurface(page).boundingBox()
  await page.screenshot({ path: imagePath('sqlserver-inference'), clip: { ...box, width: Math.min(box.width, 720), height: Math.min(box.height, 220) } })
  await settings(page, { 'outputType.computed': false })
  await expect(labels(page)).toHaveText(['decimal(38,2)', 'bigint', extended])
  await settings(page, { 'outputType.aggregates': false })
  await expect(labels(page)).toHaveText(['bigint', extended])
  await settings(page, { 'outputType.windows': false, 'nullability.origin': false })
  await expect(labels(page)).toHaveText(['nullable'])
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(inferenceSample)
  await settings(page, {
    'outputType.mode': null, 'nullability.mode': null, 'nullability.origin': null,
    'outputType.direct': null, 'outputType.computed': null, 'outputType.aggregates': null, 'outputType.windows': null
  })
  await expect(labels(page)).toHaveCount(0)
}

async function checkKeyHints(page, mod, google = false) {
  const script = sample => google ? sample.replace('SUBSTRING', 'SUBSTR') : sample
  const paste = async sample => {
    await pasteScript(page, mod, script(sample))
    await page.keyboard.press('Escape')
  }
  await paste(keySample)
  await settings(page, { enabled: true, defaultMode: 'off', 'argument.mode': 'always', 'partialKey.mode': 'always',
    'relationship.mode': 'off', 'appearance.maxWidth': 480, 'appearance.labels': 4 })
  const partial = google ? 'Unenforced FK also uses TenantId' : 'FK also uses TenantId'
  const roles = google ? ['value', 'position', 'length'] : ['expression', 'start', 'length']
  await expect(labels(page)).toHaveText([...roles, partial])
  const prefix = google ? 'bigquery' : 'sqlserver'
  await captureEditor(page, prefix + '-arguments-partial-key')
  await settings(page, { 'argument.literalsOnly': true })
  await expect(labels(page)).toHaveText([...roles.slice(1), partial])
  await settings(page, { 'argument.mode': 'off' })
  await expect(labels(page)).toHaveText([partial])
  await palette(page, 'Inspect Query Hints')
  await expect(quickInputRows(page)).toContainText('Preview')
  await quickInput(page).screenshot({ path: imagePath(prefix + '-missing-key-preview') })
  await page.keyboard.press('Escape')
  await paste(fullKeySample)
  await settings(page, { 'relationship.mode': 'always', 'partialKey.mode': 'off' })
  await expect(labels(page)).toHaveText([google ? 'Unenforced FK · FK_Sales · o → c' : 'Enforced FK · FK_Sales · o → c · Unique target'])
  await captureEditor(page, prefix + '-relationship')
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(script(fullKeySample))
  if (google) {
    await settings(page, { 'relationship.unenforced': false })
    await expect(labels(page)).toHaveCount(0)
  } else {
    await paste(implicitSample)
    await settings(page, { 'insertTarget.mode': 'always' })
    await expect(labels(page)).toHaveText(['→ INSERT CustomerId', '→ INSERT TenantId'])
    await captureEditor(page, 'implicit-destinations')
    await settings(page, { 'insertTarget.implicit': false })
    await expect(labels(page)).toHaveCount(0)
  }
  await settings(page, { enabled: !google, defaultMode: google ? 'statement' : 'off', 'argument.mode': null,
    'argument.literalsOnly': null, 'relationship.mode': null, 'partialKey.mode': null, 'relationship.unenforced': null,
    'insertTarget.mode': null, 'insertTarget.implicit': null, 'appearance.maxWidth': null, 'appearance.labels': null })
}

async function checkMappings(page, mod) {
  await settings(page, { defaultMode: 'off', 'insertTarget.mode': 'always' })
  await pasteScript(page, mod, valuesSample)
  const row = ['→ INSERT CustomerId', '→ INSERT PostalCode']
  await expect(labels(page)).toHaveText(row)
  await captureEditor(page, 'values-first')
  await settings(page, { 'insertTarget.rows': 'all' })
  await expect(labels(page)).toHaveText([...row, ...row])
  await captureEditor(page, 'values-all')
  await settings(page, { 'insertTarget.rows': null })
  await pasteScript(page, mod, importSample)
  await page.keyboard.press('Escape')
  await expect(labels(page)).toHaveText([...row, ...row])
  // From the end of SELECT, Down lands in account.
  await editorTextbox(page).focus()
  await page.keyboard.press(editorDocumentKeys.top)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.press('ArrowDown')
  const origin = (await snapshot(page)).selections
  expect(origin).toMatchObject([{ positionLineNumber: 3, positionColumn: 7 }])
  const capture = async name => {
    const box = await editorSurface(page).boundingBox()
    await page.screenshot({ path: imagePath(name), clip: { ...box, width: Math.min(box.width, 670), height: Math.min(box.height, 280) } })
  }
  await capture('insert-target')
  // The INSERT column list wraps at 40. Labels on the SELECT lines still
  // correspond to the same four slots after the editor recomputes line offsets.
  const wrap = enabled => page.evaluate(enabled => window.varia.updateSettings({
    'textEditor.sql.wordWrap': enabled ? true : null,
    'textEditor.monaco.wordWrapMode': enabled ? 'wordWrapColumn' : null,
    'textEditor.monaco.wordWrapColumn': enabled ? 40 : null
  }), enabled)
  try {
    expect(await wrap(true)).toMatchObject({ ok: true })
    await expect.poll(() => editorLines(page).count()).toBeGreaterThan(importSample.split('\n').length)
    await expect(labels(page)).toHaveText([...row, ...row])
    await capture('wrap')
    expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(importSample)
  } finally {
    expect(await wrap(false)).toMatchObject({ ok: true })
  }
  await settings(page, { 'insertTarget.targetType': true })
  const typedTargets = ['→ INSERT CustomerId · bigint', '→ INSERT PostalCode · varchar(12)']
  await expect(labels(page)).toHaveText([...typedTargets, ...typedTargets])
  await capture('insert-target-types')
  await settings(page, { 'insertTarget.mode': 'off', 'insertTarget.targetType': null, 'setMapping.mode': 'always', 'setMapping.typeDetail': false })
  await expect(labels(page)).toHaveText(['UNION #1 → id', 'UNION #2 → code'])
  await capture('set-mapping')
  await settings(page, { 'setMapping.typeDetail': true })
  await expect(labels(page)).toHaveText(['UNION #1 → id · result bigint', 'UNION #2 → code · result varchar(10)'])
  await capture('set-result-types')
  await settings(page, { 'setMapping.typeDetail': null, 'setMapping.mode': null, 'insertTarget.mode': null, 'trace.mode': 'onDemand', 'trace.trigger': 'caret' })
  await expect(labels(page)).toHaveCount(0)
  await editorTextbox(page).focus()
  expect((await snapshot(page)).selections).toEqual(origin)
  await palette(page, 'Show Query Hints Now')
  const revealed = queryTraceHighlights(page, 'background')
  await expect(revealed).toHaveCount(5)
  await palette(page, 'Next Trace Hop')
  await expect.poll(async () => (await snapshot(page)).selections).not.toEqual(origin)
  await palette(page, 'Previous Trace Hop')
  await expect.poll(async () => (await snapshot(page)).selections).toEqual(origin)
  await palette(page, 'Next Trace Hop')
  await palette(page, 'Return to Trace Origin')
  await expect.poll(async () => (await snapshot(page)).selections).toEqual(origin)
  await palette(page, 'Show Query Hints Now')
  await expect(revealed).toHaveCount(0)
  await settings(page, { 'trace.trigger': 'command' })
  for (const style of ['background', 'underline', 'outline']) {
    await settings(page, { 'trace.style': style })
    await palette(page, 'Trace Query Column')
    const marks = queryTraceHighlights(page, style)
    await expect(marks).toHaveCount(5)
    await capture('trace-' + style)
    await palette(page, 'Inspect Column Trace…')
    await expect(option(page, 'Output 1 · id')).toContainText('Line 3, column 5 · Origin')
    await expect(option(page, 'Destination 1')).toBeVisible()
    await expect(option(page, 'Source · Customers')).toBeVisible()
    await expect(option(page, 'Source · Subscribers')).toBeVisible()
    if (style === 'background') await quickInput(page).screenshot({ path: imagePath('trace-inspector') })
    await page.keyboard.press('Escape')
    await palette(page, 'Next Trace Hop')
    await expect.poll(async () => (await snapshot(page)).selections).not.toEqual(origin)
    if (style === 'background') await capture('trace-next')
    await palette(page, 'Return to Trace Origin')
    await expect.poll(async () => (await snapshot(page)).selections).toEqual(origin)
    await page.keyboard.press('Escape')
    await expect(marks).toHaveCount(0)
  }
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(importSample)
  await pasteScript(page, mod, scopeSample)
  await page.keyboard.press('Escape')
  await settings(page, { 'lineage.mode': 'always', 'lineage.source': 'base', 'lineage.qualification': 'full' })
  await expect(labels(page)).toHaveText(['← dbo.Orders.Total', '← dbo.Orders.Total'])
  await capture('lineage-base')
  await settings(page, { 'lineage.source': 'nearest', 'lineage.qualification': 'alias' })
  await expect(labels(page)).toHaveText(['← o.Total', '← sales.amount'])
  await capture('lineage-nearest')
  await settings(page, { 'lineage.mode': null, 'lineage.qualification': null, 'lineage.source': null, 'trace.style': 'background' })
  const point = await editorWordPoint(page, 'Revenue')
  await page.mouse.click(point.x, point.y)
  await palette(page, 'Trace Query Column')
  await expect(queryTraceHighlights(page, 'background')).toHaveCount(4)
  await capture('trace-cte')
  await page.keyboard.press('Escape')
  await checkTraceInputs(page, mod)
  await settings(page, { enabled: false, 'trace.pin': null, 'trace.trigger': null, 'trace.mode': null, defaultMode: 'statement' })
}

async function checkTraceInputs(page, mod) {
  await pasteScript(page, mod, traceSample)
  await page.keyboard.press('Escape')
  const gross = await editorWordPoint(page, 'gross')
  const customer = await editorWordPoint(page, 'customer_id')
  await page.mouse.click(gross.x, gross.y)
  // A lost press leaves the caret after Invoices, whose own trace has three highlights.
  expect((await snapshot(page)).selections[0]).toMatchObject({ positionLineNumber: 2 })
  await settings(page, { 'trace.mode': 'always', 'trace.style': null, 'trace.trigger': 'caret' })
  const marks = queryTraceHighlights(page, 'background')
  // The aliased output, two operands and their shared table. The other output stays out of this trace.
  await expect(marks).toHaveCount(4)
  await captureEditor(page, 'trace-caret')
  await page.mouse.click(customer.x, customer.y)
  await expect(marks).toHaveCount(2)
  await settings(page, { 'trace.trigger': 'selection', 'trace.pin': true })
  await expect(marks).toHaveCount(0)
  await page.mouse.dblclick(gross.x, gross.y)
  await expect(marks).toHaveCount(4)
  const origin = (await snapshot(page)).selections
  expect(Math.abs(origin[0].positionColumn - origin[0].selectionStartColumn)).toBe('gross'.length)
  await captureEditor(page, 'trace-selection')
  await page.mouse.click(customer.x, customer.y)
  await page.mouse.move(0, 0)
  await expect.poll(async () => (await snapshot(page)).selections[0].positionLineNumber).toBe(3)
  await expect(marks).toHaveCount(4)
  await captureEditor(page, 'trace-pinned')
  await palette(page, 'Previous Trace Hop')
  await expect.poll(async () => (await snapshot(page)).selections[0]).toMatchObject({ positionLineNumber: 4, positionColumn: 6 })
  await captureEditor(page, 'trace-previous')
  await palette(page, 'Inspect Column Trace…')
  await expect(quickInputActive(page)).toContainText('Invoices')
  await expect(option(page, 'Expression · subtotal')).toBeVisible()
  await expect(option(page, 'Expression · tax')).toBeVisible()
  await expect(option(page, 'customer_id')).toHaveCount(0)
  await quickInput(page).screenshot({ path: imagePath('trace-inputs') })
  await page.keyboard.press('Escape')
  await palette(page, 'Return to Trace Origin')
  await expect.poll(async () => (await snapshot(page)).selections).toEqual(origin)
  await page.keyboard.press('End')
  await page.keyboard.insertText(' ')
  await expect(marks).toHaveCount(0)
}

async function checkWildcards(page, mod, languageCalls) {
  await pasteScript(page, mod, starSample)
  await page.keyboard.press('Escape')
  await editorTextbox(page).focus()
  const lookups = (await languageCalls('language.lookup')).length
  await settings(page, { enabled: true, defaultMode: 'off', 'starCount.mode': 'always' })
  await expect(labels(page)).toHaveText('4 columns')
  await expect(queryHintActions(page)).toHaveCount(0)
  await captureEditor(page, 'star-count')
  await settings(page, { 'starPreview.mode': 'always', 'starCount.mode': 'off' })
  const actions = queryHintActions(page)
  await expect(actions).toHaveText('Preview Columns')
  await expect(labels(page)).toHaveCount(0)
  await captureEditor(page, 'star-preview-action')
  await actions.click()
  await expect(quickInputRows(page)).toHaveCount(4)
  await expect(option(page, 'TotalAmount')).toContainText('decimal(19,4)')
  await quickInput(page).screenshot({ path: imagePath('star-preview') })
  await page.keyboard.press('Escape')
  await page.mouse.move(0, 0)
  await expect(quickInput(page)).toBeHidden()
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(starSample)
  await settings(page, { 'starAction.mode': 'always', 'starPreview.mode': 'off' })
  await expect(actions).toHaveText('Expand * · 4 columns')
  await captureEditor(page, 'star-action')
  await settings(page, { 'starAction.detail': 'brief' })
  await expect(actions).toHaveText('Expand *')
  expect(await languageCalls('language.lookup')).toHaveLength(lookups)
  await actions.click()
  await expect.poll(async () => (await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe('SELECT OrderId, CustomerId, PlacedAt, TotalAmount\nFROM dbo.Orders o')
  await expect(editorLines(page).first()).toHaveText('SELECT OrderId, CustomerId, PlacedAt, TotalAmount')
  await expect(actions).toHaveCount(0)
  await captureEditor(page, 'star-expanded')
  await page.keyboard.press(`${mod}+Z`)
  await expect.poll(async () => (await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(starSample)
  await checkWideStar(page, mod)
  await settings(page, { 'starAction.mode': 'off', 'insertTarget.mode': 'always' })
  await pasteScript(page, mod, starMappingSample)
  await page.keyboard.press('Escape')
  const target = await editorWordPoint(page, 'BuyerKey')
  await page.mouse.click(target.x, target.y)
  await expect(labels(page)).toHaveText(['OrderId → INSERT OrderKey', 'CustomerId → INSERT BuyerKey'])
  await captureEditor(page, 'star-insert')
  await settings(page, { 'insertTarget.mode': null, 'lineage.mode': 'always', 'lineage.qualification': 'alias' })
  await expect(labels(page)).toHaveText(['OrderId ← o.OrderId', 'CustomerId ← o.CustomerId'])
  await captureEditor(page, 'star-lineage')
  await settings(page, { 'lineage.mode': null, 'lineage.qualification': null, 'trace.mode': 'onDemand', 'trace.trigger': 'command' })
  await palette(page, 'Trace Query Column')
  await expect(queryTraceHighlights(page, 'background')).toHaveCount(3)
  await captureEditor(page, 'star-trace')
  await page.keyboard.press('Escape')
  await settings(page, { 'trace.mode': 'off', 'narrowing.mode': 'always', 'appearance.maxWidth': 600 })
  // Monaco can split one long label into multiple spans. Verify its complete text.
  await expect.poll(async () => (await labels(page).allTextContents()).join('').replaceAll('\u00a0', ' ').trim())
    .toBe('#2 CustomerId · Width risk · varchar(64) → varchar(8) · bytes')
  await expect(actions).toHaveCount(0)
  await captureEditor(page, 'star-narrowing')
  await settings(page, { 'narrowing.mode': null, 'appearance.maxWidth': null })
  await settings(page, { enabled: false, defaultMode: 'statement', 'starPreview.mode': null, 'starCount.mode': null,
    'starAction.mode': null, 'starAction.detail': null, 'trace.mode': null, 'trace.trigger': null })
  await expect(actions).toHaveCount(0)
}

async function checkWideStar(page, mod) {
  await settings(page, { 'starAction.detail': null })
  await pasteScript(page, mod, wideStarSample)
  await page.keyboard.press('Escape')
  const action = queryHintActions(page)
  await expect(action).toHaveText('Expand * · 201 columns')
  await captureEditor(page, 'star-wide')
  const { text, version, selections } = await snapshot(page)
  const { notice, approve, cancel } = starExpansionNotice(page, 201)
  await action.click()
  await expect(notice).toContainText('Expanding SELECT * will insert 201 columns (above the 200-column limit).')
  await notice.screenshot({ path: imagePath('star-confirm') })
  expect(await snapshot(page)).toMatchObject({ text, version, selections })
  await cancel.click()
  await expect(notice).toBeHidden()
  expect(await snapshot(page)).toMatchObject({ text, version, selections })

  // A second invocation must request fresh consent and make exactly one undoable edit.
  await action.click()
  await expect(notice).toBeVisible()
  expect(await snapshot(page)).toMatchObject({ text, version, selections })
  await approve.click()
  await expect(notice).toBeHidden()
  await expect.poll(async () => (await snapshot(page)).text).toBe(text.replace('*', wideStarColumns.join(', ')))
  await editorTextbox(page).focus()
  await page.keyboard.press(mod + '+Z')
  await expect.poll(async () => (await snapshot(page)).text).toBe(text)
}

/** Use only Varia's normal commands, settings and model. No proof labels are mounted in the activated checks. */
// Keep inspection out of the independent projection cache and reveal checks.
const inspectionOff = Object.fromEntries([
  'cteColumns', 'cteReferences', 'cteSchema', 'tempColumns', 'tempReads', 'tempWrites', 'tempSchema',
  'objectKind', 'objectColumns', 'objectIndexes', 'objectPeek'
].map(id => [[id, 'mode'].join('.'), 'off']))

export async function checkSqlServerHints(page, mod, application, languageCalls, connectionId, failures) {
  const requests = () => languageCalls('language.queryHints')
  const before = await activity(languageCalls)
  await pasteScript(page, mod, hintSamples.sqlserver)
  await page.keyboard.press('Escape')
  expect(await requests()).toHaveLength(0)
  await settings(page, { enabled: true, defaultMode: 'off', typingPause: 100 })
  await checkMenu(page)
  await palette(page, 'Set Query Hint Visibility for This Tab…')
  await expect(option(page, 'Output Type')).toBeVisible()
  await quickInput(page).screenshot({ path: imagePath('kinds') })
  await option(page, 'Output Type').click()
  await expect(option(page, 'Always')).toBeVisible()
  await quickInput(page).screenshot({ path: imagePath('tab-visibility') })
  // The startup and test-only UI ran disabled, then the entire picker flow ran with every family Off.
  expect(await requests()).toHaveLength(0)
  await expect(labels(page)).toHaveCount(0)
  await option(page, 'Always').click()
  await expect(labels(page)).toHaveText(['tinyint', 'varchar(64)'])
  await expect(editorLines(page).nth(1)).toHaveText(/^\s*a,\s+tinyint\s*$/)
  await expect(editorLines(page).nth(2)).toHaveText(/^\s*b\s+varchar\(64\)\s*$/)
  expect((await requests()).at(-1).params).toMatchObject({ families: ['outputType'], context: { providerId: 'sqlserver', connectionId, database: 'AppData' } })
  const active = (await requests()).length
  const gap = async () => {
    const xs = await positions(labels(page))
    return xs.length === 2 && xs.every(x => x !== null) ? Math.abs(xs[0] - xs[1]) : NaN
  }
  await expect.poll(gap).toBeLessThanOrEqual(2)
  await captureEditor(page, 'output-types-aligned')
  await settings(page, { 'appearance.align': 'off' })
  await expect.poll(gap).toBeGreaterThan(2)
  await captureEditor(page, 'output-types')
  await settings(page, { 'appearance.align': null })
  await expect.poll(gap).toBeLessThanOrEqual(2)
  expect(await requests()).toHaveLength(active)
  await palette(page, 'Inspect Query Hints')
  await expect(quickInputBox(page)).toBeFocused()
  await expect(option(page, 'varchar(64)')).toContainText('Indexed column')
  await quickInput(page).screenshot({ path: imagePath('inspect') })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect.poll(async () => (await snapshot(page)).selections[0]).toMatchObject({ positionLineNumber: 3, positionColumn: 6 })
  await palette(page, 'Hide This Kind of Query Hint…')
  await expect(option(page, 'Output Type')).toBeVisible()
  await quickInput(page).screenshot({ path: imagePath('hide') })
  await option(page, 'Output Type').click()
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
    await expect(labels(page)).toHaveText(['tinyint', 'varchar(64)', 'b'])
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
  if (process.platform !== 'darwin') {
    await page.keyboard.press('Shift+F10')
    await queryHintMenuItem(page, 'Query Hints').click()
    await expect(queryHintOverflow(page)).toBeVisible()
    await queryHintMenuItem(page, 'Inspect Query Hints').click()
    await expect(quickInputRows(page)).toHaveCount(4)
    await page.keyboard.press('Escape')
    await expect(editorTextbox(page)).toBeFocused()
    await expect(queryHintOverflow(page)).toBeVisible()
  }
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
    defaultMode: 'always', 'outputType.mode': null, 'nullability.mode': null, 'ordinal.mode': null, 'appearance.labels': null,
    // A temporary reveal of an on-demand statement action legitimately needs new
    // graph facts. Keep this check scoped to style changes on the same projections.
    'describeSchema.mode': 'off', 'run.mode': 'off', 'ctePreview.mode': 'off',
    'insertTarget.mode': null, 'setMapping.mode': null, 'trace.mode': null, 'lineage.mode': null,
    'implicitConversion.mode': null, 'narrowing.mode': null,
    'starCount.mode': null, 'starPreview.mode': null, 'starAction.mode': null,
    'argument.mode': null, 'partialKey.mode': null, 'relationship.mode': null, ...inspectionOff
  })
  const complete = ['tinyint', 'varchar(64)', 'nullable', 'b']
  await expect(labels(page)).toHaveText(complete)
  await editorTextbox(page).focus()
  await page.keyboard.press(editorDocumentKeys.top)
  await expect.poll(async () => {
    const [a, b, nullable, ordinal] = await positions(labels(page))
    return linedUp(a, b, ordinal) && nullable > b
  }).toBe(true)
  await captureEditor(page, 'sqlserver')
  const theme = await page.evaluate(async () => (await window.varia.getThemeState()).value.preference.mode)
  try {
    await page.evaluate(() => window.varia.setThemePreference({ mode: 'light' }))
    await expect(editorSurface(page)).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(labels(page)).toHaveText(complete)
    await captureEditor(page, 'sqlserver-light')
  } finally {
    await page.evaluate(mode => window.varia.setThemePreference({ mode }), theme)
  }
  const analyzed = (await requests()).length
  await checkLabelStyles(page, complete)
  expect(await requests()).toHaveLength(analyzed)
  await settings(page, { 'outputType.casing': 'upper', 'nullability.style': 'symbol' })
  await expect(labels(page)).toHaveText(['TINYINT', 'VARCHAR(64)', '?', 'b'])
  await captureEditor(page, 'compact')
  await settings(page, { 'outputType.casing': null, 'nullability.style': null })
  await expect(labels(page)).toHaveText(complete)
  // Smart tracks the column at the caret. A selection filter applies even during temporary reveal.
  await editorTextbox(page).focus()
  await page.keyboard.press(editorDocumentKeys.top)
  await settings(page, { defaultMode: 'smart' })
  await expect(labels(page)).toHaveText(['b'])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.press('ArrowLeft')
  await expect(labels(page)).toHaveText(['tinyint', 'b'])
  await captureEditor(page, 'smart')
  await settings(page, { 'outputType.scope': 'selection', 'nullability.scope': 'selection', 'ordinal.scope': 'selection' })
  await expect(labels(page)).toHaveCount(0)
  await page.keyboard.press('Shift+ArrowLeft')
  await expect(labels(page)).toHaveText(['tinyint'])
  await palette(page, 'Show Query Hints Now')
  await expect(labels(page)).toHaveText(['tinyint'])
  await captureEditor(page, 'selection')
  await settings(page, { 'outputType.scope': null })
  await expect(labels(page)).toHaveText(['tinyint', 'varchar(64)'])
  // Monaco owns the first Escape and collapses the selection. The second ends Show Hints Now.
  await page.keyboard.press('Escape')
  await expect.poll(async () => {
    const selection = (await snapshot(page)).selections[0]
    return selection.positionColumn === selection.selectionStartColumn
  }).toBe(true)
  await expect(labels(page)).toHaveText(['tinyint', 'varchar(64)'])
  await page.keyboard.press('Escape')
  await expect(labels(page)).toHaveText(['tinyint'])
  await settings(page, { defaultMode: 'statement', 'outputType.scope': null, 'nullability.scope': null, 'ordinal.scope': null })
  await expect(labels(page)).toHaveText(complete)
  expect(await requests()).toHaveLength(analyzed)
  await settings(page, { 'run.mode': null, 'ctePreview.mode': null })
  await palette(page, 'Toggle Query Hints for This Tab')
  await expect(labels(page)).toHaveCount(0)
  await palette(page, 'Toggle Query Hints for This Tab')
  await expect(labels(page)).toHaveText(complete)
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(hintSamples.sqlserver)
  await checkInference(page, mod)
  await checkFocusedInspection(page, mod, languageCalls)
  await checkKeyHints(page, mod)
  await withHintWidth(page, 800, async () => {
    // The priority check needs room for both the detailed conversion and its overflow button.
    await checkConversions(page, mod, 'sqlserver', languageCalls)
    await checkMappings(page, mod)
    await checkInspection(page, mod, languageCalls, 'sqlserver')
    await expect(labels(page)).toHaveCount(0)
    await checkWildcards(page, mod, languageCalls)
  })
  expect(await activity(languageCalls)).toEqual(before)
  console.log('Query hints: SQL Server types, keyboard inspection, visibility, presets, conflicts, hold and overflow passed.')
  await checkDescribeHints(page, mod, languageCalls, connectionId)
  await pasteScript(page, mod, hintSamples.sqlserver)
  await withHintWidth(page, 940, async () => {
    await checkRunHints(page, mod, languageCalls, 'sqlserver', connectionId)
    await checkCtePreview(page, mod, languageCalls, 'sqlserver', connectionId)
  }, 1200)
}

async function checkDescribeHints(page, mod, languageCalls, connectionId) {
  const calls = () => languageCalls('language.describeOutput')
  const before = await activity(languageCalls)
  expect(await calls()).toHaveLength(0)
  await pasteScript(page, mod, hintSamples.describe)
  await page.keyboard.press('Escape')
  await settings(page, {
    enabled: true, defaultMode: 'always', 'describeSchema.mode': 'onDemand', 'describeSchema.inline': true,
    'appearance.statementDensity': 'full', 'appearance.icons': true
  })
  await expect(labels(page)).toHaveText(['tinyint'])
  const action = queryHintActions(page).filter({ hasText: 'Describe Output Schema…' })
  await expect(action).toHaveCount(0)
  await palette(page, 'Show Query Hints Now')
  await expect(action).toBeVisible()
  await captureEditor(page, 'describe-action')
  expect(await calls()).toHaveLength(0)

  await action.click()
  await expect(quickInputActive(page)).toContainText('Cancel')
  const send = option(page, 'Send to SQL Server')
  await expect(send).toContainText('language-server-a · AppData')
  await quickInput(page).screenshot({ path: imagePath('describe-prompt') })
  await page.keyboard.press('Enter')
  await expect(editorTextbox(page)).toBeFocused()
  expect(await calls()).toHaveLength(0)

  await settings(page, { 'describeSchema.mode': 'always', 'appearance.statementDensity': 'compact', 'appearance.icons': false })
  const compact = queryHintActions(page).filter({ hasText: 'Describe Schema…' })
  await expect(compact).toBeVisible()
  await captureEditor(page, 'describe-compact')
  await compact.click()
  await expect(quickInputActive(page)).toContainText('Cancel')
  await send.click()
  await expect(option(page, '2 · customer')).toContainText('varchar(64) · May be null')
  await expect(option(page, '1 · a')).toContainText('tinyint · Not null')
  await quickInput(page).screenshot({ path: imagePath('describe-result') })
  await option(page, '2 · customer').click()
  await expect.poll(async () => (await snapshot(page)).selections[0]).toMatchObject({ positionLineNumber: 3, positionColumn: 5 })
  await expect(labels(page)).toHaveText(['tinyint', 'varchar(64)', 'may be null'])
  await page.mouse.move(0, 0)
  await expect(quickInput(page)).toBeHidden()
  await captureEditor(page, 'describe-inline')
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(hintSamples.describe)
  const requests = await calls()
  expect(requests).toHaveLength(1)
  expect(requests[0].params).toMatchObject({ connectionId, database: 'AppData' })
  expect(requests[0].params.text.replaceAll('\r\n', '\n')).toBe(hintSamples.describe)
  await palette(page, 'Inspect Query Hints')
  await expect(option(page, 'varchar(64)')).toContainText('SQL Server result description')
  await quickInput(page).screenshot({ path: imagePath('describe-inspect') })
  await page.keyboard.press('Escape')

  await palette(page, 'Describe Output Schema…')
  await expect(quickInputActive(page)).toContainText('Cancel')
  await page.keyboard.press('Escape')
  await expect(editorTextbox(page)).toBeFocused()
  await expect(labels(page)).toHaveText(['tinyint'])
  await page.keyboard.press(`${mod}+A`)
  await expect(compact).toHaveCount(0)
  expect(await calls()).toHaveLength(1)
  expect(await activity(languageCalls)).toEqual(before)
  await settings(page, {
    enabled: false, defaultMode: 'statement', 'describeSchema.mode': null, 'describeSchema.inline': null,
    'appearance.statementDensity': null, 'appearance.icons': null
  })
  await expect(labels(page)).toHaveCount(0)
  console.log('Describe output schema required consent, matched one SQL Server result and left the editor and execution state intact.')
}

async function checkParameterHint(page, mod, languageCalls) {
  const ui = queryHintParameter(page)
  const bind = async change => {
    await ui.chip.click()
    await expect(ui.dialog).toBeVisible()
    await change()
    await ui.close.click()
    await expect(ui.dialog).toBeHidden()
  }
  await pasteScript(page, mod, hintParameter)
  await page.keyboard.press('Escape')
  await expect(ui.chip).toHaveAccessibleName('Parameters (1) (1 unset)')
  await expect.poll(async () => (await languageCalls('language.queryHints')).at(-1)?.params.text).toBe(hintParameter)
  await expect(labels(page)).toHaveCount(0)
  await bind(async () => {
    // Not filled in yet is no mistake.
    await expect(ui.value).toBeVisible()
    await expect(ui.value).not.toHaveAttribute('aria-invalid', 'true')
    await ui.value.fill('42')
  })
  await expect(labels(page)).toHaveText('STRING')
  await bind(async () => {
    await ui.type.selectOption('INT64')
    await expect(ui.value).toHaveValue('42')
    await ui.dialog.screenshot({ path: imagePath('bigquery-parameter-binding') })
  })
  await expect(labels(page)).toHaveText('INT64')
  await captureEditor(page, 'bigquery-parameter')
  await palette(page, 'Inspect Query Hints')
  await expect(option(page, 'INT64')).toContainText('BigQuery parameter type')
  await expect(quickInput(page)).not.toContainText('42')
  await quickInput(page).screenshot({ path: imagePath('bigquery-parameter-inspect') })
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  // Keep both the SQL and type constant. An invalid value alone must revoke the hint.
  await bind(async () => {
    await ui.value.fill('sample')
    await expect(ui.value).toHaveAttribute('aria-invalid', 'true')
    await ui.dialog.screenshot({ path: imagePath('bigquery-parameter-invalid') })
  })
  await expect(labels(page)).toHaveCount(0)
  await bind(() => ui.value.fill('7'))
  await expect(labels(page)).toHaveText('INT64')
  // Change only the binding shape. The array inherits the valid scalar as its first item.
  await bind(() => ui.array.check())
  await expect(labels(page)).toHaveText('ARRAY<INT64>')
  await captureEditor(page, 'bigquery-parameter-array')
  expect((await snapshot(page)).text).toBe(hintParameter)

  await pasteScript(page, mod, hintPositional)
  await page.keyboard.press('Escape')
  await expect(ui.chip).toHaveAccessibleName('Parameters (1) (1 unset)')
  await bind(async () => {
    await ui.positionalType.selectOption('DATE')
    await ui.positionalValue.fill('2025-06-01')
  })
  await expect(labels(page)).toHaveText('DATE')
  await captureEditor(page, 'bigquery-parameter-positional')
  await pasteScript(page, mod, hintSamples.bigquery)
  await page.keyboard.press('Escape')
  await expect(labels(page)).toHaveText(['INT64', 'STRING', 'customer'])
}

export async function checkBigQueryHints(page, mod, languageCalls, connectionId) {
  // Isolate hint activity before the first edit. Cost hygiene debounces its own
  // language.lookup and could otherwise run between the two wildcard checks.
  expect(await page.evaluate(() => window.varia.updateSettings({
    'textEditor.googleSql.dryRunDiagnostics': false, 'textEditor.googleSql.costHygieneHints': false
  }))).toMatchObject({ ok: true })
  const before = await activity(languageCalls)
  const disabled = (await languageCalls('language.queryHints')).length
  await pasteScript(page, mod, hintSamples.bigquery)
  await page.keyboard.press('Escape')
  // Keep global types disabled. The saved BigQuery override must survive the restart.
  await settings(page, { enabled: true, 'outputType.mode': 'off', 'nullability.mode': 'off' })
  await expect(labels(page)).toHaveText(['INT64', 'STRING', 'customer'])
  await expect.poll(async () => {
    const xs = await positions(labels(page))
    return xs.length === 3 && linedUp(...xs)
  }).toBe(true)
  await captureEditor(page, 'bigquery')
  const calls = (await languageCalls('language.queryHints')).slice(disabled)
  expect(calls.at(-1).params).toMatchObject({ families: ['argument', 'implicitConversion', 'insertTarget', 'lineage', 'narrowing', 'ordinal', 'outputType', 'partialKey', 'relationship', 'setMapping', 'starAction', 'starCount', 'starPreview', 'trace'], context: { providerId: 'bigquery', connectionId } })
  expect(calls.every(call => call.params.context.providerId === 'bigquery')).toBe(true)
  await checkParameterHint(page, mod, languageCalls)
  const wide = 'SELECT *\nFROM `varia-fake.sales.daily_metrics`'
  const saved = (await page.evaluate(() => window.varia.getSettings())).value.values
  await settings(page, { 'starAction.mode': 'always' })
  expect(await page.evaluate(() => window.varia.updateSettings({ 'textEditor.googleSql.costHygieneHints': true }))).toMatchObject({ ok: true })
  await pasteScript(page, mod, wide)
  await page.keyboard.press('Escape')
  const action = queryHintActions(page).filter({ hasText: 'Expand *' })
  await expect(action).toHaveText(['Expand * · wide table'])
  await captureEditor(page, 'bigquery-wide-table')
  await settings(page, { 'starAction.mode': 'off' })
  await expect(action).toHaveCount(0)
  await settings(page, { 'starAction.mode': 'always' })
  await expect(action).toHaveCount(1)
  await action.click()
  await expect.poll(async () => (await snapshot(page)).text).toContain('measure_18')
  await editorTextbox(page).focus()
  await page.keyboard.press(editorDocumentKeys.top)
  await expect(editorLines(page).first()).toContainText('measure_1')
  await captureEditor(page, 'bigquery-wide-expanded')
  await page.keyboard.press(`${mod}+Z`)
  await expect.poll(async () => (await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(wide)
  // The original Quick Fix remains available beside the one advisory action.
  await page.keyboard.press(editorDocumentKeys.top)
  await page.keyboard.press('End')
  await page.keyboard.press('ArrowLeft')
  await expect(action).toHaveText(['Expand * · wide table'])
  await page.keyboard.press(mod + '+Period')
  const fixes = quickFixMenu(page)
  await expect(fixes.getByText('Expand SELECT *', { exact: true })).toBeVisible()
  await fixes.screenshot({ path: imagePath('bigquery-wide-quick-fix') })
  await page.keyboard.press('Escape')
  await expect(fixes).toBeHidden()

  // The cached advisory must take the same confirmation path as the ordinary edit.
  await pasteScript(page, mod, wide.replace('daily_metrics', 'daily_metrics_archive'))
  await page.keyboard.press('Escape')
  await expect(action).toHaveText(['Expand * · wide table'])
  const { text, version } = await snapshot(page)
  const wideLookups = (await languageCalls('language.lookup')).length
  await action.click()
  const { notice: confirm, cancel } = starExpansionNotice(page, 201)
  await expect(confirm).toBeVisible()
  await confirm.screenshot({ path: imagePath('bigquery-wide-confirm') })
  await cancel.click()
  await expect(confirm).toBeHidden()
  expect(await snapshot(page)).toMatchObject({ text, version })
  expect(await languageCalls('language.lookup')).toHaveLength(wideLookups)
  await settings(page, {
    'starAction.mode': saved['textEditor.queryHints.starAction.mode'],
    'starAction.detail': saved['textEditor.queryHints.starAction.detail']
  })
  expect(await page.evaluate(() => window.varia.updateSettings({ 'textEditor.googleSql.costHygieneHints': false }))).toMatchObject({ ok: true })
  await pasteScript(page, mod, hintSamples.bigquery)
  await page.keyboard.press('Escape')
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(hintSamples.bigquery)
  // Isolate the grouping ordinals and name-based mappings from the saved type override.
  await settings(page, { 'trace.mode': 'off', 'outputType.bigquery.mode': 'off' })
  await pasteScript(page, mod, groupedSample)
  await expect(labels(page)).toHaveText(['id', 'customer'])
  await captureEditor(page, 'group-by')
  await settings(page, { enabled: false, 'trace.mode': null })
  await expect(labels(page)).toHaveCount(0)
  await pasteScript(page, mod, namedSample)
  await page.keyboard.press('Escape')
  await withHintWidth(page, 940, async () => {
    await settings(page, { enabled: true, 'setMapping.mode': 'always',
      'setMapping.positions': false, 'setMapping.typeDetail': false })
    await expect(labels(page)).toHaveText(['UNION BY NAME → #2 amount', 'UNION BY NAME → #1 id'])
    await captureEditor(page, 'set-by-name', 170, 940)
    await settings(page, { 'setMapping.typeDetail': true })
    await expect(labels(page)).toHaveText(['UNION BY NAME → #2 amount · result INT64', 'UNION BY NAME → #1 id · result INT64'])
    await captureEditor(page, 'bigquery-set-result-types', 170, 940)
  })
  await settings(page, { 'setMapping.byName': false })
  await expect(labels(page)).toHaveCount(0)
  await settings(page, { enabled: false, 'outputType.bigquery.mode': 'always', 'setMapping.mode': null,
    'setMapping.positions': null, 'setMapping.byName': null, 'setMapping.typeDetail': null })
  await pasteScript(page, mod, nestedSample)
  await page.keyboard.press('Escape')
  await settings(page, { enabled: true, 'outputType.depth': 2, 'outputType.computed': true, 'outputType.windows': true })
  const nested = ['INT64', 'FLOAT64', 'INT64']
  await expect(labels(page)).toHaveText(['ARRAY<STRUCT<INT64>>', ...nested])
  await captureEditor(page, 'bigquery-nested')
  await settings(page, { 'outputType.depth': 1 })
  await expect(labels(page)).toHaveText(['ARRAY<STRUCT>', ...nested])
  await settings(page, { 'outputType.depth': 0 })
  await expect(labels(page)).toHaveText(['ARRAY', ...nested])
  await captureEditor(page, 'bigquery-outer-type')
  await settings(page, { 'outputType.computed': false })
  await expect(labels(page)).toHaveText(['INT64', 'INT64'])
  await settings(page, { 'outputType.windows': false })
  await expect(labels(page)).toHaveText(['INT64'])
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(nestedSample)
  await settings(page, { enabled: false, 'outputType.bigquery.mode': 'off', 'outputType.depth': null,
    'outputType.computed': null, 'outputType.windows': null })
  await checkConversions(page, mod, 'bigquery', languageCalls)
  await expect(labels(page)).toHaveCount(0)
  await checkKeyHints(page, mod, true)
  await settings(page, { 'outputType.bigquery.mode': 'always' })
  await pasteScript(page, mod, googleStarSample)
  await page.keyboard.press('Escape')
  const lookups = (await languageCalls('language.lookup')).length
  await settings(page, { enabled: true, defaultMode: 'off', 'starCount.mode': 'always', 'starPreview.mode': 'always' })
  await expect(labels(page)).toHaveText('4 columns')
  await expect(queryHintActions(page)).toHaveText('Preview Columns')
  await captureEditor(page, 'bigquery-star-count')
  await queryHintActions(page).click()
  await expect(quickInputRows(page)).toHaveCount(4)
  await expect(option(page, 'tags')).toContainText('ARRAY<STRING>')
  await quickInput(page).screenshot({ path: imagePath('bigquery-star-preview') })
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(googleStarSample)
  expect(await languageCalls('language.lookup')).toHaveLength(lookups)
  await settings(page, { enabled: false, defaultMode: 'statement', 'starCount.mode': null, 'starPreview.mode': null,
    'outputType.bigquery.mode': 'off' })
  await withHintWidth(page, 800, () => checkInspection(page, mod, languageCalls, 'bigquery'))
  await settings(page, { 'outputType.bigquery.mode': 'always' })
  await pasteScript(page, mod, hintSamples.bigquery)
  await page.keyboard.press('Escape')
  expect(await activity(languageCalls)).toEqual(before)
  await withHintWidth(page, 720, () => checkEstimateHints(page, mod, languageCalls))
  expect(await page.evaluate(() => window.varia.updateSettings({
    'textEditor.googleSql.dryRunDiagnostics': null, 'queryExecution.bigQuery.showCost': null, 'textEditor.googleSql.costHygieneHints': null
  }))).toMatchObject({ ok: true })
  console.log('Query hints: the saved BigQuery override and GoogleSQL ordinals work in a second session.')
}

export async function checkBigQueryRunHints(page, mod, languageCalls, connectionId) {
  expect(await page.evaluate(() => window.varia.updateSettings({
    'textEditor.googleSql.dryRunDiagnostics': false, 'textEditor.googleSql.costHygieneHints': false
  }))).toMatchObject({ ok: true })
  await pasteScript(page, mod, hintSamples.bigquery)
  await page.keyboard.press('Escape')
  await withHintWidth(page, 940, async () => {
    await checkRunHints(page, mod, languageCalls, 'bigquery', connectionId)
    await checkCtePreview(page, mod, languageCalls, 'bigquery', connectionId)
  }, 1200)
  expect(await page.evaluate(() => window.varia.updateSettings({
    'textEditor.googleSql.dryRunDiagnostics': null, 'textEditor.googleSql.costHygieneHints': null
  }))).toMatchObject({ ok: true })
}

async function checkEstimateHints(page, mod, languageCalls) {
  // A normal edit starts one existing diagnostic. Presentation and inspection cannot add more.
  const actions = queryHintActions(page)
  const dryRuns = async () => (await languageCalls('bigquery.dryRun')).length
  const requests = await dryRuns()
  await settings(page, { enabled: true, 'scanBytes.mode': 'always', 'scanCost.mode': 'always', 'estimateDetails.mode': 'always',
    'outputType.detail': 'detailed' })
  expect(await page.evaluate(() => window.varia.updateSettings({ 'textEditor.googleSql.dryRunDiagnostics': true }))).toMatchObject({ ok: true })
  await expect(actions).toHaveCount(0)
  await editorTextbox(page).focus()
  await page.keyboard.press(editorDocumentKeys.bottom)
  await page.keyboard.type(' ')
  await page.keyboard.press('Backspace')
  await expect(actions).toHaveText(['Estimated 5.00 GiB scanned', 'Estimated $0.03 on demand', 'View Estimate'])
  await captureEditor(page, 'estimate')
  await palette(page, 'Inspect Query Hints')
  await expect(option(page, 'Type STRING')).toContainText('BigQuery estimate')
  await quickInput(page).screenshot({ path: imagePath('estimate-inspect') })
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  expect(await dryRuns()).toBe(requests + 1)
  await actions.filter({ hasText: 'View Estimate' }).click()
  await expect(option(page, 'US on-demand pricing')).toBeVisible()
  await quickInput(page).screenshot({ path: imagePath('estimate-details') })
  await page.keyboard.press('Escape')
  await settings(page, { 'scanBytes.mode': 'off', 'estimateDetails.mode': 'off' })
  await expect(actions).toHaveText('Estimated $0.03 on demand')
  await captureEditor(page, 'estimate-price')
  expect(await page.evaluate(() => window.varia.updateSettings({ 'queryExecution.bigQuery.showCost': 'bytes' }))).toMatchObject({ ok: true })
  await expect(actions).toHaveCount(0)
  await settings(page, { 'scanBytes.mode': 'always', 'scanBytes.unit': 'mib' })
  await expect(actions).toHaveText('Estimated 5,120 MiB scanned')
  await captureEditor(page, 'estimate-bytes')
  await settings(page, { 'scanBytes.mode': 'off', 'estimateDetails.mode': 'always' })
  await expect(actions).toHaveText('View Estimate')
  await actions.click()
  await expect(quickInputRows(page)).toHaveCount(2)
  await expect(quickInput(page)).not.toContainText(/\$|GiB|MiB|on-demand pricing/)
  await page.keyboard.press('Escape')
  expect(await dryRuns()).toBe(requests + 1)
  // Taking focus in the details ends the modifier preview. Its verified explanation
  // must remain readable until the picker closes without sending another request.
  await expect(quickInput(page)).toBeHidden()
  await editorTextbox(page).focus()
  await page.keyboard.down(mod)
  await page.keyboard.down('Shift')
  try {
    await expect(actions).toHaveAttribute('aria-description', /Statement dry run/)
    await actions.click()
    await expect(quickInputBox(page)).toBeFocused()
  } finally {
    await page.keyboard.up('Shift')
    await page.keyboard.up(mod)
  }
  await expect(option(page, 'Statement dry run')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  await expect(actions).toHaveCount(0)
  expect(await dryRuns()).toBe(requests + 2)
  // Keep the bytes-only preference. One new document estimate supplies both the label and its caveat.
  await settings(page, { 'scanBytes.mode': 'always', 'scanBytes.unit': 'auto' })
  await pasteScript(page, mod, groupedSample)
  await page.keyboard.press('Escape')
  await expect(actions).toHaveText(['Lower bound ≈ 8.00 GiB scanned', 'View Estimate'])
  await captureEditor(page, 'estimate-lower-bound')
  await actions.filter({ hasText: 'View Estimate' }).click()
  await expect(quickInputRows(page)).toHaveText([
    'Document dry run', 'Lower bound. The query may process more data.', 'Lower bound ≈ 8.00 GiB scanned'
  ])
  await quickInput(page).screenshot({ path: imagePath('estimate-lower-bound-details') })
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  expect(await dryRuns()).toBe(requests + 3)
  await settings(page, { enabled: false, 'scanBytes.mode': null, 'scanCost.mode': null, 'estimateDetails.mode': null,
    'scanBytes.unit': null, 'outputType.detail': null })
  await expect(actions).toHaveCount(0)
}
