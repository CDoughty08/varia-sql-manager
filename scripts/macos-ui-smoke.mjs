// Compact macOS Electron UI smoke check (package.yml): verifies the real native Menu.getApplicationMenu() structure,
// Meta shortcuts (New Query, Command Palette), and a fake-backend query execution and results grid render.
import { electron, expect } from './fixtures/smoke.mjs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { shapes } from '../tests/fixtures/backend/shapes.mjs'
import { backendReady, connectDialogWindow, documentTabs, expectEditorShown, gridCell, outputPane, outputStatus, quickInput, resultGrid, submitConnect, toolbarButton } from './fixtures/ui.mjs'

if (process.platform !== 'darwin') {
  throw new Error(`scripts/macos-ui-smoke.mjs is a macOS-only smoke check (current platform: ${process.platform}).`)
}

await mkdir('artifacts', { recursive: true })
const profile = await mkdtemp(resolve('artifacts', 'macos-ui-profile-'))
const control = await mkdtemp(resolve('artifacts', 'macos-ui-backend-'))
const env = {
  ...process.env,
  VARIA_SMOKE_TEST: '1',
  VARIA_TEST_USER_DATA: profile,
  VARIA_TEST_BACKEND: 'workbench',
  VARIA_TEST_NODE: process.execPath,
  VARIA_TEST_BACKEND_DIR: control,
  VARIA_TEST_SAFE_STORAGE: 'test'
}
delete env.ELECTRON_RUN_AS_NODE

let application
const failures = []
const watchdog = setTimeout(() => {
  console.error('macOS UI smoke exceeded its time limit.')
  application?.process()?.kill()
  process.exit(1)
}, 240_000)

try {
  application = await electron.launch({ args: ['.'], env })
  const page = await application.firstWindow()
  page.setDefaultTimeout(30_000)
  page.on('pageerror', error => failures.push(error.message))
  await application.evaluate(({ BrowserWindow, dialog }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win.isVisible()) win.show()
    win.focus()
    win.webContents.focus()
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false })
  })

  await expectEditorShown(page)
  await expect(backendReady(page, 'fake')).toHaveText('Ready', { timeout: 60_000 })

  // 1. Real native Menu.getApplicationMenu() structure and key command items.
  const menuInfo = await application.evaluate(({ Menu }) => {
    const menu = Menu.getApplicationMenu()
    if (!menu) return null
    const top = menu.items.map(item => ({ id: item.id ?? '', label: item.label, role: item.role ?? '', hasSubmenu: Boolean(item.submenu?.items?.length) }))
    const pick = id => {
      const item = menu.getMenuItemById(id)
      return item ? { id: item.id, label: item.label, accelerator: item.accelerator ?? '', enabled: item.enabled } : null
    }
    return {
      top,
      appAbout: pick('help.about@app'),
      newQuery: pick('file.new'),
      save: pick('file.save'),
      commandPalette: pick('workbench.showCommands'),
      execute: pick('query.execute'),
      about: pick('help.about')
    }
  })
  expect(menuInfo).not.toBeNull()
  expect(menuInfo.top[0].hasSubmenu).toBe(true)
  expect(menuInfo.top.slice(1).map(item => item.id)).toEqual(['menu.file', 'menu.edit', 'menu.view', 'menu.query', 'menu.tools', 'menu.window', 'menu.help'])
  expect(menuInfo.top.slice(1).map(item => item.label)).toEqual(['File', 'Edit', 'View', 'Query', 'Tools', 'Window', 'Help'])
  expect(menuInfo.appAbout).toMatchObject({ id: 'help.about@app', label: 'About Varia', enabled: true })
  expect(menuInfo.newQuery).toMatchObject({ id: 'file.new', label: 'New Query', accelerator: 'Cmd+N', enabled: true })
  expect(menuInfo.save).toMatchObject({ id: 'file.save', label: 'Save', accelerator: 'Cmd+S' })
  expect(menuInfo.commandPalette).toMatchObject({ id: 'workbench.showCommands', label: 'Command Palette…', accelerator: 'Cmd+Shift+P', enabled: true })
  expect(menuInfo.execute).toMatchObject({ id: 'query.execute', label: 'Execute' })
  expect(menuInfo.about).toMatchObject({ id: 'help.about', label: 'About Varia', enabled: true })

  const outputMenu = () => application.evaluate(({ Menu }) => {
    const item = id => Menu.getApplicationMenu().getMenuItemById(id)
    return {
      toggle: item('view.toggleResultsPane').checked,
      enabled: ['window.results', 'window.messages', 'window.plan', 'window.statistics', 'window.planHistory'].map(id => item(id).enabled),
      removed: ['pane.tabWithResults', 'pane.tabWithMessages', 'pane.tabWithPlan'].filter(id => item(id))
    }
  })
  await expect.poll(outputMenu).toEqual({ toggle: false, enabled: [true, true, false, false, true], removed: [] })

  // 2. Connect to the fake workbench server so query execution runs against it (and New Query inherits the connection).
  await toolbarButton(page, 'Connect').click()
  const { window: connectWin, dialog: connectDialog } = await connectDialogWindow(application)
  await connectDialog.getByLabel('Server Name', { exact: true }).fill('server-a')
  await connectDialog.getByLabel('Authentication', { exact: true }).selectOption('windows')
  await submitConnect(connectWin, connectDialog)
  await application.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) { win.focus(); win.webContents.focus() }
  })

  // 3. Real Meta shortcuts: Meta+n (New Query) and Meta+Shift+p (Command Palette).
  const textbox = page.locator('.monaco-editor [role="textbox"]').first()
  await textbox.focus()
  const tabsBefore = await documentTabs(page).getByRole('tab').count()
  await page.keyboard.press('Meta+n')
  await expect(documentTabs(page).getByRole('tab')).toHaveCount(tabsBefore + 1)

  await page.keyboard.press('Meta+Shift+p')
  await expect(quickInput(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(quickInput(page)).toHaveCount(0)

  // 4. Fake-backend query execution and results grid render.
  const activeTextbox = page.locator('.monaco-editor [role="textbox"]').last()
  await activeTextbox.focus()
  await page.keyboard.press('Meta+a')
  await page.keyboard.insertText('-- varia-fake: sets=W1*5')
  await page.keyboard.press('F5')
  await expect(outputStatus(page)).toContainText(/^Completed · /, { timeout: 30_000 })
  const grid = resultGrid(page, 'Result 1')
  await expect(grid).toBeVisible()
  const row0 = shapes.W1.row(0).map(value => value ?? 'NULL')
  await expect(gridCell(grid, 0, 0)).toHaveText(String(row0[0]))
  await expect(gridCell(grid, 0, 1)).toHaveText(String(row0[1]))

  await expect.poll(outputMenu).toEqual({ toggle: true, enabled: [true, true, false, false, true], removed: [] })
  await page.keyboard.press('Meta+r')
  await expect(outputPane(page)).toHaveCount(0)
  await expect.poll(outputMenu).toMatchObject({ toggle: false })
  await page.keyboard.press('Meta+r')
  await expect(gridCell(grid, 0, 1)).toHaveText(String(row0[1]))
  await expect.poll(outputMenu).toMatchObject({ toggle: true })
  expect(failures).toEqual([])
  console.log('macOS UI smoke passed: native application menu, Meta shortcuts (New Query, Command Palette), and fake-backend results grid verified.')
} finally {
  clearTimeout(watchdog)
  if (application) await application.close()
  await rm(profile, { recursive: true, force: true })
  await rm(control, { recursive: true, force: true })
}
