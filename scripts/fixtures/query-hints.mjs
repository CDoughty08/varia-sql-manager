import { expect } from './smoke.mjs'
import { hintInsert, hintJob, hintSamples } from '../../tests/fixtures/backend/query-hints.mjs'
import {
  clickToClose, dialogClosed, dialogWindow, editorHover, editorLines, editorSurface, editorTextbox, editorWordPoint, openMenus,
  hideOutput, outputPane, queryHintActions, queryHintJobDetails, queryHintPlan, resultGrid, queryHintLabels, queryHintMenuItem, queryHintOptions, queryHintOverflow,
  quickInput, quickInputActive, quickInputBox, quickInputRows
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
  expect(await mount(page, [...items, action], { align: 'projection' })).toBe(true)
  await expect(labels).toHaveCount(3)
  await expect(queryHintActions(page).filter({ hasText: 'View results' })).toBeVisible()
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

  expect(await mount(page, [...items, action, { ...action, label: 'View history' }], { align: 'off', actionCap: 1 })).toBe(true)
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
  await checkAlignedMultiple(page, mod, application)
  console.log('Query hints preserve SQL, selection and scroll and support aligned and compact layouts, inspection and overflow.')
}

async function checkAlignedMultiple(page, mod, application) {
  const sql = 'SELECT\n    a,\n    b,\n    cde\nFROM dbo.SampleOrders\nORDER BY 2'
  await pasteScript(page, mod, application, sql)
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
      const inset = node => Number(/^inset\(0px ([\d.]+)px(?: round .+)?\)$/.exec(getComputedStyle(node).clipPath)?.[1])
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
  await show(items, 'projection')
  await captureEditor(page, 'aligned-group')
  await dispose(page)

  const next = 'SELECT invoice_total'
  await pasteScript(page, mod, application, sql + ';\n\n' + next + '\nFROM dbo.Invoices')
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
  await editorTextbox(sibling).focus()
  await expect(queryHintLabels(sibling)).toHaveCount(0)
  await dispose(page)
  await expect(queryHintLabels(owner)).toHaveCount(0)
  await editorTextbox(owner).focus()
}

const imagePath = name => 'artifacts/query-hints-' + name + '.png'
const labels = page => queryHintLabels(page)
const option = (page, label) => quickInputRows(page).filter({ hasText: label })

async function captureEditor(page, name, height = 170) {
  const box = await editorSurface(page).boundingBox()
  await page.screenshot({ path: imagePath(name), clip: { ...box, width: Math.min(box.width, 720), height: Math.min(box.height, height) } })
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
    const fill = rgba(css.backgroundColor)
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
  await expect(ui.hintPreview('light')).toHaveText('· View results')
  await ui.hintKind.selectOption('outputType')
  await expect(output('darkColor')).toHaveValue(accent.dark)
  await ui.button('Reset Output type appearance').click()
  for (const field of ['style', 'fontSize', 'opacity']) await expect(output(field)).toHaveValue('inherit')
  for (const field of ['darkColor', 'lightColor']) await expect(output(field)).toHaveValue('')
  await expect(ui.hintPreview('dark')).toHaveAttribute('data-style', 'softFill')
  await ui.hintKind.selectOption('viewResults')
  await expect(ui.hintPreview('dark')).toHaveText('· View results')
  await ui.button('Reset View results appearance').click()
  await ui.hintKind.selectOption('outputType')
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
  await expect(ui.control('viewPlan.showJobId')).not.toBeChecked()
  await ui.control('viewPlan.showJobId').focus()
  await capture('bigquery-plan')

  await move('appearance', 'Appearance')
  await configureAppearance(ui, capture)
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
  await ui.control('outputType.sqlserver.mode').selectOption('always')
  await expect(ui.control('outputType.sqlserver.mode')).toHaveAttribute('aria-description', /Always \(provider override\)/)
  await capture('sqlserver')
  await ui.control('outputType.sqlserver.mode').selectOption('inherit')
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

async function checkRunHints(page, mod, application, languageCalls, provider, connectionId) {
  const big = provider === 'bigquery', original = hintSamples[provider]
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
  const modes = {
    'lastRun.mode': 'always', 'duration.mode': 'always', 'rowCount.mode': 'always',
    'viewResults.mode': 'always', 'viewJob.mode': 'always', 'appearance.actionCap': 8,
    'viewPlan.mode': 'off', 'viewPlan.showJobId': false
  }
  await settings(page, { enabled: true, resultSchema: true, ...modes })
  await expect(labels(page).first()).toBeVisible()
  await expect(actions).toHaveCount(0)
  expect(await runs()).toBe(before)
  await execute()
  await expect(resultGrid(page)).toBeVisible()
  await expect(shows('Ran just now')).toBeVisible()
  await expect(shows('42 ms')).toBeVisible()
  await expect(shows('1 row returned')).toBeVisible()
  await expect(shows('View results')).toBeVisible()
  if (big) await expect(shows('View job')).toBeVisible()
  expect((await languageCalls('query.execute')).at(-1).params.runHints).toMatchObject({ schema: true })
  await hide()
  await captureEditor(page, provider + '-last-run')
  await palette(page, 'Inspect Query Hints')
  await expect(option(page, big ? 'STRING' : 'varchar(96)')).toContainText('Execution result')
  await quickInput(page).screenshot({ path: imagePath(provider + '-observed') })
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toBeHidden()
  const resultStyle = {
    'viewResults.appearance.style': 'brackets', 'viewResults.appearance.fontSize': '13',
    'viewResults.appearance.opacity': '100', 'viewResults.appearance.darkColor': accent.dark
  }
  const view = shows('View results')
  if (!big) {
    const analyzed = (await languageCalls('language.queryHints')).length
    await page.mouse.move(0, 0)
    await settings(page, resultStyle)
    await expect(view).toHaveText('[View results]')
    await expect(view).toHaveAccessibleName('View results')
    await expect.poll(() => painted(view)).toEqual([{ size: 13, ink: [255, 205, 128], opacity: 100, fill: 0 }])
    await expect(shows('42 ms')).toHaveText('42 ms')
    await captureEditor(page, 'style-action')
    expect(await languageCalls('language.queryHints')).toHaveLength(analyzed)
  }
  await view.click()
  await expect(resultGrid(page)).toBeVisible()
  await page.screenshot({ path: imagePath(provider + '-view-results') })
  await hide()
  if (!big) {
    await settings(page, resetKeys(resultStyle))
    await expect(view).toHaveText('View results')
    await expect.poll(() => painted(view)).toMatchObject([{ size: 12, opacity: 85, fill: 9 }])
  }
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
    await expect(shows('Check plan')).toHaveCount(0)

    // The statement link uses its own settings and a single metadata read, independent of Job History.
    await settings(page, { 'viewJob.mode': 'off', 'viewPlan.mode': 'always', 'viewPlan.priority': 100 })
    await expect(shows('Check plan')).toBeVisible()
    await expect(shows('View job')).toHaveCount(0)
    await expect(shows('Check plan')).not.toContainText(hintJob.jobId)
    await captureEditor(page, 'bigquery-check-plan')
    await settings(page, { 'viewPlan.showJobId': true, 'appearance.maxWidth': 500 })
    await expect(shows('Check plan')).toContainText(hintJob.jobId)
    await captureEditor(page, 'bigquery-plan-id')
    expect(await languageCalls('bigquery.jobs.plan')).toHaveLength(plans)
    await shows('Check plan').click()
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
    await settings(page, { 'viewPlan.showJobId': false, 'viewPlan.priority': null, 'appearance.maxWidth': null })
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
  }
  await settings(page, { enabled: false, resultSchema: null, ...Object.fromEntries(Object.keys(modes).map(key => [key, null])) })
  await expect(actions).toHaveCount(0)
  await expect(labels(page)).toHaveCount(0)
  if (!big) await pasteScript(page, mod, application, original)
  expect(await runs()).toBe(before + (big ? 1 : 2))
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
  const complete = ['tinyint', 'varchar(64)', 'nullable', 'b']
  await expect(labels(page)).toHaveText(complete)
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+Home`)
  await expect.poll(async () => {
    const [a, b, nullable, ordinal] = await positions(labels(page))
    return linedUp(a, b, ordinal) && nullable > b
  }).toBe(true)
  await captureEditor(page, 'sqlserver')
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
  await page.keyboard.press(`${mod}+Home`)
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
  await expect(labels(page)).toHaveText(['INT64', 'STRING', 'customer'])
  await expect.poll(async () => {
    const xs = await positions(labels(page))
    return xs.length === 3 && linedUp(...xs)
  }).toBe(true)
  await captureEditor(page, 'bigquery')
  const calls = (await languageCalls('language.queryHints')).slice(disabled)
  expect(calls.at(-1).params).toMatchObject({ families: ['ordinal', 'outputType'], context: { providerId: 'bigquery', connectionId } })
  expect(calls.every(call => call.params.context.providerId === 'bigquery')).toBe(true)
  await settings(page, { enabled: false })
  await expect(labels(page)).toHaveCount(0)
  expect((await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(hintSamples.bigquery)
  expect(await activity(languageCalls)).toEqual(before)
  await checkRunHints(page, mod, application, languageCalls, 'bigquery', connectionId)
  expect(await page.evaluate(() => window.varia.updateSettings({ 'textEditor.googleSql.dryRunDiagnostics': null }))).toMatchObject({ ok: true })
  console.log('Query hints: the saved BigQuery override and GoogleSQL ordinals work in a second session.')
}
