import { expect } from './smoke.mjs'
import {
  editorHover, editorLines, editorSurface, editorTextbox, editorWordPoint, queryHintActions, queryHintLabels, queryHintOverflow,
  quickInputBox, quickInputRows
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

export async function checkQueryHintEditor(page, mod, application) {
  const sql = 'SELECT\n    a,\n    customer_name,  -- billing contact\n    total\nFROM dbo.Invoices'
  // Paste to preserve the fixture's exact columns. Simulated multiline typing invokes auto-indent.
  await editorTextbox(page).focus()
  await page.keyboard.press(`${mod}+A`)
  await application.evaluate(({ clipboard }, text) => clipboard.writeText(text), sql)
  await page.keyboard.press(`${mod}+V`)
  await expect.poll(async () => (await snapshot(page)).text.replaceAll('\r\n', '\n')).toBe(sql)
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
